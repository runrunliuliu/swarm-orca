"""The per-Run controller: owner lifecycle only, and no second population after a loss.

`FakeNative` returns the receipts the real CLI returns (`worker-stop` settles only with
`state: stopped` and no `lastError`; release reports `released`/`retained`). The test clock advances on
sleep, so a bounded wait is an assertion about the wait, not a slow test.
"""

from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import tempfile
import unittest

from peer_swarm import plan as plan_module
from peer_swarm.controller import Controller, fold
from peer_swarm.journal import AppendLog
from peer_swarm.native import NativeOutcomeUnknown, NativeRefusal


class Clock:
    def __init__(self):
        self.now = datetime(2026, 1, 1, tzinfo=timezone.utc)

    def __call__(self):
        return self.now

    def sleep(self, seconds):
        self.now = self.now + timedelta(seconds=seconds)


def sha(text):
    return plan_module.digest(text.encode("utf-8"))


class FakeNative:
    def __init__(self, *, board=False, members=2):
        self.board = board
        self.members = members
        self.run_creates = 0
        self.worker_starts = []
        self.worker_worktrees = []
        self.stops = []
        self.releases = []
        self.retires = []
        self.revokes = []
        self.closes = []
        self.events = []
        self.bound_run = None
        self.start_unknown = set()
        self.stop_receipt = None
        self.stop_refusal = None
        self.release_receipt = None
        self.release_refusal = None
        self.retire_refusal = None
        self.close_refusal = None
        self.closed_runs = set()

    def grant_show(self, grant):
        return {"state": {"valid": True},
                "grant": {"objectiveText": "optimise the kernel",
                          "maxWorkers": self.members,
                          "boardConfig": {"schemaVersion": 1,
                                          "boardEnabled": self.board}},
                "run": self.bound_run}

    def run_create_granted(self, *, objective, grant):
        self.run_creates += 1
        self.events.append("run_create")
        self.bound_run = {"id": "run-1"}
        return {"run": {"id": "run-1", "objective": objective, "consumer_generation": 1},
                "effectsApplied": True}

    def run_show(self, run):
        return {"run": {"id": run, "consumer_generation": 1}}

    def worker_start(self, *, prompt, worktree, agent, run, member, title):
        if member in self.start_unknown:
            raise NativeOutcomeUnknown("peer_native_outcome_unknown", member=member)
        self.worker_starts.append(member)
        self.worker_worktrees.append(worktree)
        self.events.append("start:" + member)
        return {"runId": run, "taskId": "t-" + member, "dispatchId": "d-" + member,
                "state": "ready"}

    def worker_stop(self, dispatch):
        if self.stop_refusal is not None:
            raise self.stop_refusal
        self.stops.append(dispatch)
        self.events.append("stop:" + dispatch)
        if self.stop_receipt is not None:
            return dict(self.stop_receipt)
        return {"dispatchId": dispatch, "state": "stopped", "alreadySettled": False,
                "processAction": "closed_agent_terminal"}

    def worker_release(self, dispatch):
        if self.release_refusal is not None:
            raise self.release_refusal
        self.releases.append(dispatch)
        self.events.append("release:" + dispatch)
        if self.release_receipt is not None:
            return dict(self.release_receipt)
        return {"dispatchId": dispatch, "state": "released", "processAction": "none"}

    def run_retire_strict(self, *, run, generation, decision, accept_residuals=None):
        if self.retire_refusal is not None:
            raise self.retire_refusal
        self.retires.append((run, generation))
        self.events.append("retire")
        return {"runId": run}

    def board_revoke_member(self, *, run, dispatch, reason):
        self.revokes.append((run, dispatch))
        self.events.append("revoke:" + dispatch)
        return {"changed": True}

    def board_close(self, run):
        if self.close_refusal is not None:
            raise self.close_refusal
        self.closes.append(run)
        self.events.append("close")
        # The server answers `changed: false` on a repeat; the fake does the same so a test can tell
        # "closed again" from "already closed".
        receipt = {"changed": run not in self.closed_runs, "revision": 1,
                   "closedAt": "2026-01-01T00:00:00+00:00"}
        self.closed_runs.add(run)
        return receipt


class ControllerTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.work = self.root / "work"
        self.work.mkdir(mode=0o700)
        self.archive = self.root / "archive"
        self.archive.mkdir(mode=0o700)
        self.state = self.work / ".peer-trial"
        self.slot_dir = self.state / "slots" / "slot-00"
        self.clock = Clock()

    def build(self, *, board=True, members=2, per_worker_ms=1000):
        messages = ["Optimise the kernel."] * members
        members_rows = []
        for index in range(members):
            member_id = "peer-%02d" % index
            worktree = self.work / ("wt-" + member_id)
            worktree.mkdir()
            members_rows.append({"memberId": member_id, "group": "g0", "order": index,
                                 "grantRef": {"path": str(self.root / "grant.json"),
                                              "sha256": ""}})
        grant_text = json.dumps({"schemaVersion": 1, "kind": "start_grant",
                                 "grantId": "grant-1",
                                 "objectiveText": "optimise the kernel",
                                 "maxWorkers": members,
                                 "boardConfig": {"schemaVersion": 1,
                                                 "boardEnabled": board}}) + "\n"
        (self.root / "grant.json").write_text(grant_text, encoding="utf-8")
        os.chmod(self.root / "grant.json", 0o600)
        for row in members_rows:
            row["grantRef"]["sha256"] = sha(grant_text)
        plan = {
            "schemaVersion": 1,
            "trialId": "trial-1",
            "task": {"prompt": messages[0], "promptSha256": sha(messages[0])},
            "runtime": {"cli": "orca", "profile": "trae"},
            "baseline": {"repo": str(self.work), "baseSha": "a" * 40,
                         "scaffoldSha": "b" * 40},
            "members": members_rows,
            "limits": {"maxWorkers": members, "controllerLimit": 1,
                       "launchSkewMs": 30_000, "startupTimeoutMs": 120_000,
                       "perWorkerDurationMs": per_worker_ms,
                       "trialDeadlineAt": (self.clock.now + timedelta(hours=1)).isoformat(),
                       "stopGraceMs": 30_000, "evaluatorDrainMs": 60_000},
            "budget": {"maxSubmissions": 12},
            "board": {"enabled": board},
            "evaluator": None,
            "selection": {"direction": "maximize",
                          "tieBreak": ["earliestAccepted", "candidateSha256"]},
        }
        plan_path = self.work / "plan.json"
        plan_path.write_text(json.dumps(plan) + "\n", encoding="utf-8")
        assignment = {
            "schemaVersion": 1, "slotId": "slot-00", "trialId": "trial-1",
            "planSha256": plan_module.plan_hash(plan), "planFile": str(plan_path),
            "group": "g0",
            "members": [{"memberId": row["memberId"], "order": row["order"],
                         "worktree": str(self.work / ("wt-" + row["memberId"])),
                         "selector": "path:" + str(self.work / ("wt-" + row["memberId"]))}
                        for row in members_rows],
            "workingDir": str(self.work), "archiveDir": str(self.archive),
            "stateDir": str(self.state), "slotDir": str(self.slot_dir),
            "board": {"enabled": board},
            "createdAt": self.clock.now.isoformat(),
        }
        assignment_path = self.slot_dir / "assignment.v1.json"
        assignment_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        assignment_path.write_text(json.dumps(assignment) + "\n", encoding="utf-8")
        return assignment_path

    def controller(self, assignment_path, native):
        return Controller(assignment_path, native=native, clock=self.clock,
                          sleep=self.clock.sleep).load()

    def release_intent(self):
        AppendLog(self.slot_dir / "intents.jsonl").append({"intent": "release"})

    def test_happy_path_creates_one_run_dispatches_and_retires(self):
        native = FakeNative(board=True)
        controller = self.controller(self.build(board=True), native)
        # Stop-and-release is scheduler-driven: the intent is present once the wave is quiescent.
        self.release_intent()
        result = controller.run()
        self.assertEqual(result["runId"], "run-1")
        self.assertEqual(native.run_creates, 1)
        self.assertEqual(sorted(native.worker_starts), ["peer-00", "peer-01"])
        self.assertEqual(len(native.stops), 2)
        self.assertEqual(len(native.releases), 2)
        self.assertEqual(native.retires, [("run-1", 1)])

    def test_dispatch_addresses_the_worktree_by_its_selector(self):
        # A plain path is `selector_ambiguous` whenever more than one registration scans the
        # baseline repo's `.git`; the assignment's `path:` selector is the addressable form.
        native = FakeNative(board=True)
        controller = self.controller(self.build(board=True), native)
        self.release_intent()
        controller.run()
        self.assertEqual(native.worker_worktrees,
                         ["path:" + str(self.work / "wt-peer-00"),
                          "path:" + str(self.work / "wt-peer-01")])

    def test_a_restart_adopts_the_run_and_does_not_dispatch_twice(self):
        native = FakeNative(board=True)
        assignment = self.build(board=True)
        self.release_intent()
        self.controller(assignment, native).run()
        self.assertEqual(native.run_creates, 1)
        controller = self.controller(assignment, native)
        controller.run()
        self.assertEqual(native.run_creates, 1)
        self.assertEqual(sorted(native.worker_starts), ["peer-00", "peer-01"])

    def test_an_unknown_start_is_not_retried_and_aborts_the_group(self):
        native = FakeNative(board=True, members=3)
        native.start_unknown.add("peer-01")
        controller = self.controller(self.build(board=True, members=3), native)
        self.release_intent()
        controller.run()
        self.assertEqual(native.worker_starts, ["peer-00"])
        events = [record["event"] for record in
                  AppendLog(self.slot_dir / "controller.jsonl").read()]
        self.assertIn("start_aborted", events)
        self.assertIn("worker_start_skipped", events)
        # The member after the unknown one is recorded, not left "still running" forever.
        facts = fold(AppendLog(self.slot_dir / "controller.jsonl").read())
        self.assertEqual(facts["members"]["peer-02"]["state"], "failed")

    def test_a_stop_without_exit_evidence_is_not_released(self):
        native = FakeNative(board=True)
        native.stop_receipt = {"state": "running", "alreadySettled": False,
                               "processAction": "unknown", "lastError": "close unproven"}
        controller = self.controller(self.build(board=True), native)
        result = controller.run()
        self.assertEqual(native.releases, [])
        self.assertEqual(result["phase"], "awaiting_release")
        events = [record["event"] for record in
                  AppendLog(self.slot_dir / "controller.jsonl").read()]
        self.assertIn("worker_stop_unknown", events)
        self.assertNotIn("run_retired", events)

    def test_a_lost_owner_identity_stops_without_inventing_an_owner(self):
        native = FakeNative(board=True)
        native.stop_refusal = NativeRefusal("strict_coordinator_required")
        controller = self.controller(self.build(board=True), native)
        result = controller.run()
        self.assertEqual(result["phase"], "owner_unavailable")
        self.assertEqual(native.releases, [])
        events = [record["event"] for record in
                  AppendLog(self.slot_dir / "controller.jsonl").read()]
        self.assertIn("owner_unavailable", events)

    def test_board_on_revokes_before_stop_and_closes_on_a_trial_stop(self):
        native = FakeNative(board=True)
        controller = self.controller(self.build(board=True), native)
        stop = self.state / "stop.v1.json"
        stop.parent.mkdir(mode=0o700, exist_ok=True)
        stop.write_text(json.dumps({"reason": "operator",
                                    "requestedAt": self.clock.now.isoformat()}),
                        encoding="utf-8")
        self.release_intent()
        controller.run()
        revoke_positions = [index for index, event in enumerate(native.events)
                            if event.startswith("revoke:")]
        stop_positions = [index for index, event in enumerate(native.events)
                          if event.startswith("stop:")]
        self.assertTrue(revoke_positions and stop_positions)
        self.assertLess(revoke_positions[0], stop_positions[0])
        self.assertIn("close", native.events)

    def test_a_normal_completion_closes_the_board_before_retiring(self):
        # Round 16 of the #143 acceptance: both members finished and were released, the Run was
        # retired, and `board-inspect` still reported `closedAt: null` because only a trial stop
        # closed the Board. The whole-Run fence belongs to every finished Run, not just a stopped one.
        native = FakeNative(board=True)
        controller = self.controller(self.build(board=True), native)
        self.release_intent()
        result = controller.run()
        self.assertEqual(result["phase"], "released")
        self.assertEqual(native.closes, ["run-1"])
        self.assertLess(native.events.index("close"), native.events.index("retire"))
        records = AppendLog(self.slot_dir / "controller.jsonl").read()
        closed = [record for record in records if record["event"] == "board_closed"]
        self.assertEqual(len(closed), 1)
        self.assertIs(closed[0]["details"]["closed"]["changed"], True)

    def test_the_stop_path_close_is_not_repeated_at_release(self):
        native = FakeNative(board=True)
        controller = self.controller(self.build(board=True), native)
        stop = self.state / "stop.v1.json"
        stop.parent.mkdir(mode=0o700, exist_ok=True)
        stop.write_text(json.dumps({"reason": "operator",
                                    "requestedAt": self.clock.now.isoformat()}),
                        encoding="utf-8")
        self.release_intent()
        controller.run()
        # One close, already made by the stop path; the release path reads `boardClosed` and skips.
        self.assertEqual(native.closes, ["run-1"])

    def test_a_board_that_cannot_be_closed_still_releases_and_retires(self):
        native = FakeNative(board=True)
        native.close_refusal = NativeRefusal("board_owner_required")
        controller = self.controller(self.build(board=True), native)
        self.release_intent()
        result = controller.run()
        self.assertEqual(result["phase"], "released")
        self.assertEqual(len(native.releases), 2)
        self.assertEqual(native.retires, [("run-1", 1)])
        records = AppendLog(self.slot_dir / "controller.jsonl").read()
        events = [record["event"] for record in records]
        self.assertIn("board_fence_failed", events)
        self.assertNotIn("board_closed", events)

    def test_a_board_disabled_run_never_calls_close(self):
        # Board OFF means one Run per peer, so the single-member plan is the valid shape here.
        native = FakeNative(board=False, members=1)
        controller = self.controller(self.build(board=False, members=1), native)
        self.release_intent()
        controller.run()
        self.assertEqual(native.closes, [])

    def test_a_retained_release_does_not_close_the_board(self):
        native = FakeNative(board=True)
        native.release_receipt = {"state": "retained", "reason": "user_requested"}
        controller = self.controller(self.build(board=True), native)
        self.release_intent()
        controller.run()
        # The trial is unresolved, so the fence is not final: no close while a resource is retained.
        self.assertEqual(native.closes, [])

    def test_a_retained_release_blocks_retirement(self):
        native = FakeNative(board=True)
        native.release_receipt = {"state": "retained", "reason": "user_requested"}
        controller = self.controller(self.build(board=True), native)
        self.release_intent()
        result = controller.run()
        self.assertEqual(native.retires, [])
        self.assertEqual(result["phase"], "unresolved")
        self.assertIn("run_retire_blocked", [record["event"] for record in
                                             AppendLog(self.slot_dir / "controller.jsonl").read()])

    def test_fold_maps_an_early_controller_failure_to_a_terminal_phase(self):
        # Without this the scheduler never sees a terminal phase, never tears the slot down, and the
        # trial ends on the watchdog with the reservation held.
        records = [
            {"event": "controller_prepared"},
            {"event": "controller_failed", "details": {"code": "peer_grant_unavailable"}},
            {"event": "controller_final", "details": {"phase": "failed"}},
        ]
        self.assertEqual(fold(records)["phase"], "failed")

    def test_fold_maps_run_create_failure_before_a_final_record(self):
        records = [
            {"event": "controller_prepared"},
            {"event": "run_create_failed", "details": {"code": "start_grant_worker_limit"}},
        ]
        self.assertEqual(fold(records)["phase"], "failed")

    def test_fold_maps_run_create_unknown_to_a_terminal_but_unreleased_phase(self):
        records = [
            {"event": "controller_prepared"},
            {"event": "run_create_unknown", "details": {"reason": "timeout"}},
        ]
        self.assertEqual(fold(records)["phase"], "owner_unavailable")


if __name__ == "__main__":
    unittest.main()
