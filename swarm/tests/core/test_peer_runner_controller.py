"""The per-Run controller: owner lifecycle only, and no second population after a loss.

`FakeNative` returns the receipts the real CLI returns (`worker-stop` settles only with
`state: stopped` and no `lastError`; release reports `released`/`retained`). The test clock advances on
sleep, so a bounded wait is an assertion about the wait, not a slow test.

Where the fake is *less* strict than the native server, by design and on purpose: it answers
`released` for every released member, while the native DB only makes a `succeeded`/`failed` Worker
releasable (`orca/src/main/runtime/orchestration/worker-terminal-ownership.ts:385`
`WORKER_RELEASABLE_STATES`, and `worker-terminal-release.ts:107` answers a `stopped`/`abandoned`
Worker with `retained`/`worker_state_unproven`). A trial whose members were cut off instead of
reporting `worker_done` therefore cannot retire its Run natively; that is a recorded gap in the
delivery report for issue #172, and `test_a_native_retained_stop_release_keeps_the_run_unretired`
pins the controller's behaviour for that native answer. The retirement gate itself is modelled from
`strict-retirement-residuals.ts:assertStrictRetirementResidualsAccepted`: an owned terminal no
release reached refuses retirement with `strict_coordinator_required`.
"""

from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import tempfile
import unittest

import subprocess
import sys

from peer_swarm import plan as plan_module
from peer_swarm import worker as worker_module
from peer_swarm.controller import Controller, fold
from peer_swarm.journal import AppendLog
from peer_swarm.errors import Refusal
from peer_swarm.native import NativeClient, NativeOutcomeUnknown, NativeRefusal

import peer_board_block_fixture as block_fixture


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
        self.worker_prompts = []
        self.worker_worktrees = []
        self.worker_launches = []
        self.stops = []
        self.releases = []
        self.retires = []
        self.revokes = []
        self.closes = []
        self.events = []
        self.bound_run = None
        self.start_unknown = set()
        # `member -> dispatchId` for a `worker-start` that answered `state: not_ready`. The CLI
        # created a terminal for it, so the Dispatch owns a resource no release has reached yet.
        self.start_not_ready = {}
        self.unreleased_assets = set()
        self.start_attempts = []
        self.stop_receipt = None
        self.stop_refusal = None
        self.release_receipt = None
        self.release_refusal = None
        self.retire_refusal = None
        self.close_refusal = None
        self.closed_runs = set()
        self.mail = []
        # How `worker-start` reports the launch: `echo` is the real resolver's answer (effective ==
        # requested), the others model a receipt that does not prove the plan's pin.
        self.launch_receipt = "echo"
        self.check_calls = []
        self.acked = []
        self.check_failure = None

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

    def worker_start(self, *, prompt, worktree, agent, run, member, title, model=None,
                     effort=None, backend_variant=None):
        self.start_attempts.append(member)
        if member in self.start_unknown:
            raise NativeOutcomeUnknown("peer_native_outcome_unknown", member=member)
        if member in self.start_not_ready:
            dispatch = self.start_not_ready[member]
            self.unreleased_assets.add(dispatch)
            self.events.append("start-not-ready:" + member)
            return {"runId": run, "taskId": "t-" + member, "dispatchId": dispatch,
                    "state": "not_ready", "lastError": "agent did not report ready"}
        self.worker_starts.append(member)
        self.worker_prompts.append(prompt)
        self.worker_worktrees.append(worktree)
        self.worker_launches.append({"agent": agent, "model": model, "effort": effort,
                                     "backendVariant": backend_variant})
        self.events.append("start:" + member)
        result = {"runId": run, "taskId": "t-" + member, "dispatchId": "d-" + member,
                  "state": "ready"}
        # The native receipt carries the launch it actually applied; the controller must record and
        # verify it. `requested` never stands in for `effective`.
        selection = {"agent": agent, "model": model, "effort": effort}
        if backend_variant:
            selection["backendVariant"] = backend_variant
        if self.launch_receipt == "absent":
            return result
        if self.launch_receipt == "effective_absent":
            return dict(result, launch={"requested": selection, "effective": None})
        if self.launch_receipt == "mismatch":
            wrong = dict(selection, model="host-default-model")
            return dict(result, launch={"requested": selection, "effective": wrong})
        if self.launch_receipt == "malformed":
            return dict(result, launch={"requested": selection, "effective": "gpt-5.4"})
        return dict(result, launch={"requested": selection, "effective": dict(selection)})

    def worker_stop(self, dispatch):
        if self.stop_refusal is not None:
            raise self.stop_refusal
        self.stops.append(dispatch)
        self.events.append("stop:" + dispatch)
        if self.stop_receipt is not None:
            return dict(self.stop_receipt)
        return {"dispatchId": dispatch, "state": "stopped", "alreadySettled": False,
                "processAction": "closed_agent_terminal"}

    def check_run(self, run, *, ack=None):
        """One scripted FIFO delivery at a time; `ack` drops the batch it names."""
        self.check_calls.append((run, ack))
        if self.check_failure is not None:
            raise self.check_failure
        if ack:
            self.acked.append(ack)
            self.mail = [row for row in self.mail if row["deliveryId"] != ack]
        if not self.mail:
            return {"runId": run, "deliveryId": None, "messages": [], "count": 0}
        delivery = self.mail[0]
        return {"runId": run, "deliveryId": delivery["deliveryId"],
                "messages": [dict(message) for message in delivery["messages"]],
                "count": len(delivery["messages"])}

    def worker_release(self, dispatch):
        if self.release_refusal is not None:
            raise self.release_refusal
        self.releases.append(dispatch)
        self.events.append("release:" + dispatch)
        if self.release_receipt is not None:
            receipt = dict(self.release_receipt)
        else:
            receipt = {"dispatchId": dispatch, "state": "released", "processAction": "none"}
        if receipt.get("state") == "released":
            self.unreleased_assets.discard(dispatch)
        return receipt

    def run_retire_strict(self, *, run, generation, decision, accept_residuals=None):
        if self.retire_refusal is not None:
            raise self.retire_refusal
        if self.unreleased_assets and accept_residuals is None:
            # The server refuses a retirement that would leave a terminal behind: an owned resource
            # row with no release reads as `not_requested`, and the answer is the same
            # `strict_coordinator_required` the live trial got (issue #144/#172).
            raise NativeRefusal("strict_coordinator_required", blockers=[
                {"kind": "resource", "id": sorted(self.unreleased_assets)[0],
                 "state": "not_requested"}])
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


class RecordingNative(FakeNative):
    """`FakeNative` whose `worker_start` also runs the **real** native adapter.

    Why: the prompt a test composes is only interesting if it survives the seam that actually encodes
    it. The controller hands `prompt=` to `NativeClient.worker_start`, which writes the `--spec` argv;
    faking that method would leave the last hop untested. Here every `worker-start` is encoded twice —
    once by the real `NativeClient` (captured argv, no process) and once by the fake receipt — so a test
    can assert the argv a Worker would be started with while the rest of the lifecycle stays scripted.
    """

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self.argv = []
        self._client = NativeClient("orca", runner=self._runner)

    def _runner(self, argv, timeout):
        self.argv.append(list(argv))
        return 0, json.dumps({"ok": True, "result": {"dispatchId": "d-probe",
                                                       "state": "ready"}}), ""

    def worker_start(self, **kwargs):
        self._client.worker_start(prompt=kwargs["prompt"], worktree=kwargs["worktree"],
                                  agent=kwargs["agent"], run=kwargs["run"],
                                  member=kwargs["member"], title=kwargs["title"],
                                  model=kwargs.get("model"),
                                  effort=kwargs.get("effort"),
                                  backend_variant=kwargs.get("backend_variant"))
        return super().worker_start(**kwargs)


class ControllerTest(unittest.TestCase):
    def setUp(self):
        self.reset()

    def reset(self):
        """A fresh trial root; one test may need several when it compares receipt modes."""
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

    def build(self, *, board=True, members=2, per_worker_ms=1000, evaluator=None, prompt=None,
              plan_prompt=None):
        messages = ["Optimise the kernel."] * members
        # `prompt` is what the plan hands the controller; `plan_prompt` is what `promptSha256` was
        # computed over, so a test can pin a stale hash without editing the document afterwards.
        prompt = messages[0] if prompt is None else prompt
        plan_prompt = prompt if plan_prompt is None else plan_prompt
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
            "task": {"prompt": prompt, "promptSha256": sha(plan_prompt)},
            "runtime": {"cli": "orca", "agent": "trae", "model": "gpt-5.4",
                        "effort": "high", "backendVariant": "standard"},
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
            "evaluator": evaluator,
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

    def deliver(self, native, *messages, delivery_id="del-1"):
        native.mail.append({"deliveryId": delivery_id, "messages": list(messages)})

    @staticmethod
    def worker_done(member_id, *, outcome="succeeded", dispatch=None, message_id=None):
        return {"id": message_id or ("msg-" + member_id), "type": "worker_done",
                "from_handle": "handle-" + member_id,
                "payload": json.dumps({"dispatchId": dispatch or ("d-" + member_id),
                                       "taskId": "t-" + member_id,
                                       "outcome": outcome})}

    def events(self):
        return [record["event"] for record in
                AppendLog(self.slot_dir / "controller.jsonl").read()]

    def termination(self):
        records = AppendLog(self.slot_dir / "controller.jsonl").read()
        return [record["details"].get("reason") for record in records
                if record["event"] == "run_termination"]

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

    def test_dispatch_forwards_the_plan_launch_pin_and_records_the_effective_one(self):
        native = FakeNative(board=True)
        controller = self.controller(self.build(board=True), native)
        self.release_intent()
        controller.run()
        pin = {"agent": "trae", "model": "gpt-5.4", "effort": "high",
               "backendVariant": "standard"}
        self.assertEqual(native.worker_launches[0], pin)
        records = AppendLog(self.slot_dir / "controller.jsonl").read()
        started = [record for record in records if record["event"] == "worker_started"]
        self.assertEqual(len(started), 2)
        for record in started:
            launch = record["details"]["launch"]
            self.assertEqual(launch["requested"], pin)
            self.assertEqual(launch["effective"], pin)
            self.assertEqual(launch["verdict"], "confirmed")
        # `fold` is what the scheduler reads; a launch recorded but not folded would be lost
        # before it reaches the capture and the archive.
        facts = fold(records)
        self.assertEqual(facts["members"]["peer-00"]["launch"]["effective"]["model"],
                         "gpt-5.4")
        self.assertEqual(facts["members"]["peer-00"]["launch"]["verdict"], "confirmed")

    def test_board_team_prompt_reaches_worker_start_as_raw_plus_the_canonical_block(self):
        # The documented team-prompt delta (worker-board-block.md §3): the controller composes nothing,
        # so what a Worker receives is exactly what the plan pinned. This asserts the delivered argv,
        # not that a prompt contains a keyword.
        raw = "Optimise the kernel in this worktree."
        composed = raw + "\n\n" + block_fixture.block_text()
        native = FakeNative(board=True)
        controller = self.controller(self.build(board=True, prompt=composed), native)
        self.release_intent()
        controller.run()
        self.assertEqual(native.worker_prompts, [composed, composed])
        for prompt in native.worker_prompts:
            self.assertTrue(prompt.startswith(raw + "\n\n" + block_fixture.MARKER))
            self.assertEqual(prompt.count(block_fixture.block_text()), 1)
            self.assertEqual(prompt[:prompt.index(block_fixture.MARKER)], raw + "\n\n")

    def test_the_canonical_block_survives_the_real_native_adapter_argv(self):
        # End of the chain the doc describes: the same canonical text a plan author pastes, through the
        # real Controller._dispatch and the real NativeClient encoding, to the argv a Worker is started
        # with. The fake still answers the receipt; only the last hop is real.
        raw = "Optimise the kernel in this worktree."
        block = block_fixture.block_text()
        composed = raw + "\n\n" + block
        native = RecordingNative(board=True)
        controller = self.controller(self.build(board=True, prompt=composed), native)
        self.release_intent()
        controller.run()

        specs = [argv[argv.index("--spec") + 1] for argv in native.argv]
        self.assertEqual(specs, [composed, composed])
        for argv, spec in zip(native.argv, specs):
            self.assertEqual(argv[:3], ["orca", "orchestration", "worker-start"])
            self.assertEqual(spec.count(block), 1)
            self.assertTrue(spec.startswith(raw + "\n\n" + block_fixture.MARKER))
            # The block's own command lines reach the argv untouched: no shell quoting, no trimming.
            self.assertIn("CLI orchestration worker-show --dispatch YOUR_DISPATCH_ID --json", spec)

    def test_board_off_prompt_is_the_raw_prompt_and_the_runner_adds_no_block(self):
        # Board OFF is a separate plan document; the Runner must not inject guidance on its own, so the
        # block's absence here is the assertion that there is no hidden composition step.
        raw = "Optimise the kernel in this worktree."
        native = FakeNative(board=False, members=1)
        controller = self.controller(self.build(board=False, members=1, prompt=raw), native)
        self.release_intent()
        controller.run()
        self.assertEqual(native.worker_prompts, [raw])
        self.assertNotIn(block_fixture.MARKER, native.worker_prompts[0])

    def test_a_composed_prompt_with_a_stale_pin_never_reaches_a_dispatch(self):
        # The block travels inside the hashed prompt, so an edited composed prompt with a stale
        # `promptSha256` is the plan-level refusal at load time, not a silently different launch.
        raw = "Optimise the kernel in this worktree."
        composed = raw + "\n\n" + block_fixture.block_text()
        native = FakeNative(board=True)
        with self.assertRaises(Refusal) as raised:
            self.controller(self.build(board=True, prompt=composed, plan_prompt=raw), native)
        self.assertEqual(raised.exception.code, "peer_plan_invalid")
        self.assertEqual(raised.exception.details.get("reason"), "prompt_hash_mismatch")
        self.assertEqual(native.worker_prompts, [])
        self.assertEqual(native.run_creates, 0)

    def test_an_unproven_launch_receipt_is_not_a_proven_start(self):
        # `ready` only says a Worker exists. Without a receipt that names this pin, the group is
        # stopped through the normal cutoff -> stop -> release path; the Dispatch is kept, never
        # dropped as a no-effect refusal and never replaced by a second start.
        for mode in ("absent", "effective_absent", "mismatch", "malformed"):
            with self.subTest(mode=mode):
                self.reset()
                native = FakeNative(board=True)
                native.launch_receipt = mode
                controller = self.controller(self.build(board=True), native)
                self.release_intent()
                result = controller.run()
                records = AppendLog(self.slot_dir / "controller.jsonl").read()
                events = [record["event"] for record in records]
                facts = fold(records)
                self.assertEqual(native.worker_starts, ["peer-00"])
                self.assertIn("start_aborted", events)
                self.assertIn("worker_start_skipped", events)
                self.assertIn("launch_unproven", events)
                self.assertEqual(facts["termination"], "launch_unproven")
                self.assertEqual(facts["members"]["peer-00"]["dispatchId"], "d-peer-00")
                self.assertEqual(facts["members"]["peer-00"]["launch"]["verdict"], "unproven")
                self.assertIn("worker_launch_unproven",
                              [gap["code"] for gap in facts["gaps"]])
                # The Worker that may be running is stopped and released, not abandoned.
                self.assertEqual(native.stops, ["d-peer-00"])
                self.assertEqual(native.releases, ["d-peer-00"])
                self.assertEqual(result["phase"], "released")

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

    def test_a_start_that_failed_before_its_agent_was_ready_is_released_and_retired(self):
        # #172: `worker-start` returning `state != ready` still created a terminal, so the Dispatch
        # owns a resource no release ever reached. The controller dropped the receipt's dispatch id
        # and only released settled stops, so the Run kept a `not_requested` residual and retirement
        # answered `strict_coordinator_required` — for a group in which zero Workers ever started.
        native = FakeNative(board=True)
        native.start_not_ready["peer-00"] = "d-peer-00"
        controller = self.controller(self.build(board=True), native)
        self.release_intent()
        result = controller.run()
        self.assertEqual(native.start_attempts, ["peer-00"])
        self.assertEqual(native.worker_starts, [])
        self.assertEqual(native.releases, ["d-peer-00"])
        self.assertEqual(native.retires, [("run-1", 1)])
        self.assertEqual(result["phase"], "released")
        events = self.events()
        self.assertIn("worker_start_failed", events)
        self.assertIn("start_aborted", events)
        self.assertNotIn("run_retire_blocked", events)
        # A failed start is released, never stopped: there is no agent whose exit could be proven.
        self.assertEqual(native.stops, [])

    def test_a_failed_start_whose_release_is_retained_still_blocks_retirement(self):
        # The other side of the same rule: the controller releases what it owns, and a release the
        # native side keeps as `retained` is reported as such instead of retiring the Run anyway.
        native = FakeNative(board=True)
        native.start_not_ready["peer-00"] = "d-peer-00"
        native.release_receipt = {"state": "retained", "reason": "user_takeover"}
        controller = self.controller(self.build(board=True), native)
        self.release_intent()
        result = controller.run()
        self.assertEqual(native.retires, [])
        self.assertEqual(result["phase"], "unresolved")
        self.assertIn("run_retire_blocked", self.events())
        self.assertIn("worker_release_unproven", [gap["code"] for gap in result["gaps"]])

    def test_a_native_retained_stop_release_keeps_the_run_unretired(self):
        # What the native server actually answers for a member that was *stopped* rather than
        # reported: `retained` / `worker_state_unproven` (worker-terminal-release.ts:107 — only a
        # `succeeded`/`failed` Worker is releasable). The controller must not claim that Run as
        # retired, and the scheduler then records `release_unproven` and keeps the reservation.
        native = FakeNative(board=True)
        native.release_receipt = {"state": "retained", "reason": "worker_state_unproven",
                                  "processAction": "none"}
        controller = self.controller(self.build(board=True), native)
        self.release_intent()
        result = controller.run()
        self.assertEqual(native.releases, ["d-peer-00", "d-peer-01"])
        self.assertEqual(native.retires, [])
        self.assertEqual(result["phase"], "unresolved")
        self.assertNotIn("run_retired", self.events())

    def test_fold_keeps_the_dispatch_a_failed_start_still_owns(self):
        facts = fold([
            {"event": "worker_start_failed",
             "details": {"memberId": "peer-00", "error": "not_ready",
                         "dispatchId": "d-peer-00", "taskId": "t-peer-00",
                         "lastError": "agent did not report ready"}},
            {"event": "worker_start_skipped",
             "details": {"memberId": "peer-01", "reason": "not_ready"}},
        ])
        self.assertEqual(facts["members"]["peer-00"]["dispatchId"], "d-peer-00")
        self.assertEqual(facts["members"]["peer-00"]["state"], "failed")
        self.assertIsNone(facts["members"]["peer-01"]["dispatchId"])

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

    def test_all_workers_reporting_done_end_the_run_before_the_allowance(self):
        # #162: the group used to idle until each member's per-worker allowance elapsed even when
        # every Worker had already reported worker_done. The allowance here is ten minutes, so the
        # clock proves the Run ended without spending it.
        native = FakeNative(board=True)
        controller = self.controller(self.build(board=True, per_worker_ms=600_000), native)
        self.deliver(native, self.worker_done("peer-00"), self.worker_done("peer-01"))
        self.release_intent()
        result = controller.run()
        self.assertEqual(result["phase"], "released")
        self.assertEqual(native.acked, ["del-1"])
        events = self.events()
        self.assertEqual(events.count("completion"), 2)
        self.assertNotIn("cutoff", events)
        self.assertEqual(self.termination(), ["completed"])
        self.assertEqual(native.retires, [("run-1", 1)])
        self.assertEqual(native.closes, ["run-1"])
        self.assertEqual(len(native.revokes), 2)
        self.assertEqual(self.clock.now, datetime(2026, 1, 1, tzinfo=timezone.utc))

    def test_one_report_does_not_end_a_group_that_still_has_a_running_peer(self):
        native = FakeNative(board=True)
        controller = self.controller(self.build(board=True, per_worker_ms=2000), native)
        self.deliver(native, self.worker_done("peer-00"))
        self.release_intent()
        result = controller.run()
        events = self.events()
        self.assertEqual(events.count("completion"), 1)
        self.assertEqual(events.count("cutoff"), 1)
        # A partial set of reports is not the Run's answer: the member that never reported was
        # still cut off by its own allowance, so the trial's reason is `cutoff`, not `completed`.
        self.assertEqual(self.termination(), ["cutoff"])
        self.assertEqual(len(native.releases), 2)
        self.assertEqual(result["phase"], "released")
        self.assertGreaterEqual(self.clock.now, datetime(2026, 1, 1, 0, 0, 2,
                                                          tzinfo=timezone.utc))

    def test_a_report_arriving_at_the_cutoff_boundary_is_a_completion(self):
        # The inbox is read before the clock decides: a worker_done that lands in the same poll as
        # the elapsed allowance must not be recorded as a truncated member.
        class LateMail(FakeNative):
            def __init__(self):
                super().__init__(board=False, members=1)
                self.calls = 0

            def check_run(self, run, *, ack=None):
                self.calls += 1
                if self.calls >= 2 and not self.mail:
                    self.mail.append({"deliveryId": "del-1", "messages": [
                        ControllerTest.worker_done("peer-00")]})
                return super().check_run(run, ack=ack)

        native = LateMail()
        controller = self.controller(
            self.build(board=False, members=1, per_worker_ms=1000), native)
        self.release_intent()
        result = controller.run()
        events = self.events()
        self.assertEqual(events.count("completion"), 1)
        self.assertNotIn("cutoff", events)
        self.assertEqual(self.termination(), ["completed"])
        self.assertEqual(result["phase"], "released")
        self.assertEqual(self.clock.now, datetime(2026, 1, 1, 0, 0, 1,
                                                  tzinfo=timezone.utc))

    def test_a_worker_done_for_another_dispatch_is_a_gap_not_a_completion(self):
        native = FakeNative(board=False, members=1)
        controller = self.controller(
            self.build(board=False, members=1, per_worker_ms=1000), native)
        self.deliver(native, self.worker_done("peer-00", dispatch="d-other"))
        self.release_intent()
        result = controller.run()
        events = self.events()
        self.assertEqual(events.count("completion"), 0)
        self.assertEqual(events.count("cutoff"), 1)
        self.assertEqual(self.termination(), ["cutoff"])
        self.assertIn("worker_done_unattributed", [gap["code"] for gap in result["gaps"]])

    def test_an_unreadable_inbox_keeps_enforcing_the_cutoff_and_is_recorded_once(self):
        from peer_swarm.native import NativeRefusal

        native = FakeNative(board=False, members=1)
        native.check_failure = NativeRefusal("orchestration_unavailable")
        controller = self.controller(
            self.build(board=False, members=1, per_worker_ms=1000), native)
        self.release_intent()
        result = controller.run()
        events = self.events()
        self.assertEqual(events.count("cutoff"), 1)
        self.assertEqual(events.count("mailbox_check_failed"), 1)
        self.assertEqual(self.termination(), ["cutoff"])
        self.assertIn("completion_unobserved", [gap["code"] for gap in result["gaps"]])

    def test_a_question_in_the_fifo_is_acked_and_reported_as_unhandled(self):
        # The controller is the Run's only consumer, so the FIFO must advance; a message it cannot
        # answer is a recorded gap, never silence and never a completion.
        native = FakeNative(board=False, members=1)
        question = {"id": "msg-q", "type": "question", "from_handle": "handle-peer-00",
                    "payload": json.dumps({"dispatchId": "d-peer-00", "taskId": "t-peer-00"})}
        self.deliver(native, question, self.worker_done("peer-00"))
        self.release_intent()
        controller = self.controller(
            self.build(board=False, members=1, per_worker_ms=600_000), native)
        result = controller.run()
        self.assertEqual(native.acked, ["del-1"])
        self.assertIn("peer_mailbox_message_unhandled",
                      [gap["code"] for gap in result["gaps"]])
        self.assertEqual(self.termination(), ["completed"])

    def test_a_trial_deadline_intent_is_classified_as_cutoff(self):
        # The scheduler/guardian name the whole-trial deadline `trial_deadline`; it belongs to the
        # cut-off class, not to a third experimental outcome.
        native = FakeNative(board=False, members=1)
        controller = self.controller(
            self.build(board=False, members=1, per_worker_ms=600_000), native)
        AppendLog(self.slot_dir / "intents.jsonl").append(
            {"intent": "cutoff", "reason": "trial_deadline"})
        self.release_intent()
        controller.run()
        self.assertEqual(self.termination(), ["cutoff"])

    def test_fold_maps_a_reported_completion_and_the_run_termination(self):
        facts = fold([
            {"event": "worker_done", "details": {"memberId": "peer-00",
                                                  "dispatchId": "d-peer-00",
                                                  "outcome": "succeeded",
                                                  "messageId": "m-1"}},
            {"event": "run_termination", "details": {"reason": "completed"}},
        ])
        self.assertEqual(facts["completed"]["peer-00"]["outcome"], "succeeded")
        self.assertEqual(facts["termination"], "completed")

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


    def gitify(self, members=2):
        """Turn the member directories into real worktrees so a binding has a Git directory."""
        env = {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@e", "GIT_COMMITTER_NAME": "t",
               "GIT_COMMITTER_EMAIL": "t@e", "PATH": os.environ.get("PATH", "")}
        for index in range(members):
            path = self.work / ("wt-peer-%02d" % index)
            subprocess.run(["git", "init", "-q"], cwd=path, check=True, env=env)
            subprocess.run(["git", "commit", "-q", "--allow-empty", "-m", "scaffold"],
                           cwd=path, check=True, env=env)

    def evaluator_block(self):
        return {"trialId": "trial-1", "root": str(self.root / "store"),
                "config": str(self.root / "evaluator-config.json"),
                "entry": str(self.root / "peer_evaluator.py"), "python": sys.executable}

    def test_a_member_gets_its_evaluator_binding_before_dispatch(self):
        # The Worker entry cannot be told its own id in a prompt: the Run owner writes the binding
        # into that member's own worktree Git directory before the Dispatch exists.
        native = FakeNative(board=True)
        assignment = self.build(board=True, evaluator=self.evaluator_block())
        self.gitify()
        controller = self.controller(assignment, native)
        self.release_intent()
        controller.run()
        records = AppendLog(self.slot_dir / "controller.jsonl").read()
        written = [record for record in records if record["event"] == "evaluator_binding_written"]
        self.assertEqual(sorted(row["details"]["memberId"] for row in written),
                         ["peer-00", "peer-01"])
        self.assertTrue(all(row["details"]["runId"] == "run-1" for row in written))
        binding = json.loads((worker_module.binding_path(self.work / "wt-peer-00")
                              ).read_text(encoding="utf-8"))
        self.assertEqual(binding["trialId"], "trial-1")
        self.assertEqual(binding["runId"], "run-1")
        self.assertEqual(binding["memberId"], "peer-00")
        # The binding is written before the Dispatch, so a Worker cannot start without it.
        order = [record["event"] for record in records
                 if record["event"] in ("evaluator_binding_written", "worker_started")]
        self.assertEqual(order[0], "evaluator_binding_written")
        self.assertNotIn("evaluator_binding_failed", self.events())

    def test_an_unwritable_binding_is_a_gap_not_an_aborted_group(self):
        # The member directories here are plain directories, so there is no Git directory to write
        # into. The group still runs; the missing submit channel is recorded, not hidden.
        native = FakeNative(board=True)
        controller = self.controller(self.build(board=True, evaluator=self.evaluator_block()),
                                     native)
        self.release_intent()
        controller.run()
        self.assertEqual(sorted(native.worker_starts), ["peer-00", "peer-01"])
        facts = fold(AppendLog(self.slot_dir / "controller.jsonl").read())
        self.assertEqual(sorted(gap["code"] for gap in facts["gaps"]),
                         ["evaluator_binding_unwritten", "evaluator_binding_unwritten"])

if __name__ == "__main__":
    unittest.main()
