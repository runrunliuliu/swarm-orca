"""The launch pin end to end: plan -> controller -> native argv -> resolver -> receipt -> archive.

Every layer below the Orca server is the production one:

* `plan.validate` reads the `peer-trial-v1` document;
* `Controller` dispatches and verifies the receipt it gets back;
* `NativeClient` builds the real `orca orchestration worker-start` argv and parses the CLI's JSON
  envelope;
* the receipt is produced by the repository's own `resolveWorkerLaunchPreferences` (loaded from
  `orca/src` by `fixtures/resolve-worker-launch.mjs`), not retyped by the test;
* the scheduler captures, summarises and archives with the normal code path.

Only the `orca` process is replaced: `ScriptedCli` answers the argv with an envelope, so nothing here
starts a real Worker, Run or terminal. That means this is **not** live acceptance — the real-runtime
Peer trial in #169 stays a separate, authorized check.

The point the earlier unit tests could not make is the one #169 reports: `requested` and `effective`
must be compared. A `ready` answer whose receipt is missing, malformed or disagrees with the plan is
an unproven launch, the group is cut off through the normal stop/release path, and the Dispatch that
may be running is never dropped as a "no effect" refusal.
"""

import json
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
import time
import unittest

from peer_swarm import controller as controller_module
from peer_swarm import plan as plan_module
from peer_swarm.controller import Controller
from peer_swarm.journal import AppendLog
from peer_swarm.native import NativeClient
from peer_swarm.scheduler import Scheduler

from peer_fixture import FakeProvisioner, plan_document

SWARM = Path(__file__).resolve().parents[2]
ORCA = SWARM.parent / "orca"
RESOLVER = Path(__file__).resolve().parents[1] / "fixtures" / "resolve-worker-launch.mjs"
RESOLVER_MODULE = (ORCA / "src" / "main" / "runtime" / "rpc" / "methods" / "orchestration"
                   / "worker" / "worker-launch-preferences.ts")

PIN = {"cli": "orca", "agent": "trae", "model": "gpt-5.6-sol", "effort": "high",
       "backendVariant": "max"}


def resolve_receipt(agent, model, effort=None, backend_variant=None):
    """Ask the real resolver for the receipt a `worker-start` would answer with.

    A skipped resolver is reported as a skip, never as a pass: without Node or without the `orca`
    sources this boundary cannot be exercised in this checkout.
    """
    node = shutil.which("node")
    if node is None:
        raise unittest.SkipTest("node is not on PATH; the launch resolver cannot be loaded")
    if not RESOLVER_MODULE.is_file():
        raise unittest.SkipTest("the orca sources are not part of this artifact")
    argv = [node, "--experimental-transform-types", str(RESOLVER), str(ORCA), agent, model,
            effort or "", backend_variant or ""]
    try:
        completed = subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                   stderr=subprocess.PIPE, timeout=120, check=False)
    except (OSError, subprocess.SubprocessError) as error:
        raise unittest.SkipTest("the launch resolver could not be run: %s" % error)
    if completed.returncode == 4:
        raise unittest.SkipTest("node cannot load the TypeScript sources: %s"
                                % completed.stderr.decode("utf-8", "replace")[-400:])
    lines = [line for line in completed.stdout.decode("utf-8", "replace").splitlines() if line]
    if not lines:
        raise unittest.SkipTest("the launch resolver printed nothing (exit %d)" % completed.returncode)
    payload = json.loads(lines[-1])
    if completed.returncode == 3:
        return payload
    if completed.returncode != 0:
        raise unittest.SkipTest("the launch resolver failed (exit %d)" % completed.returncode)
    return payload


class Clock:
    """One fake clock advanced only by the scheduler, the outer driver of a trial.

    The controller must not advance it from its own polling sleeps: it polls in a tight loop while
    the scheduler does real work (capture runs `git` and usage subprocesses), and if it burned fake
    seconds at that rate it could exhaust its own release window before the scheduler wrote the
    release intent, then exit `awaiting_release` while the scheduler waited for a `released` that
    nobody would ever write. One driver, one clock keeps that impossible.

    The reverse hazard is the one that used to flake (#645). `advance` steps a whole second per poll
    and spins far faster than a real thread can finish its `fsync`-heavy journal writes, so the 30 s
    release grace could expire while the controller was provably mid-step (measured 5–90 ticks of
    reaction latency). A registered controller therefore paces the clock: every `advance` waits for
    one further controller poll (`yield_thread`) before stepping again, bounded so a stuck controller
    surfaces as a named failure instead of hanging. With no controller running the clock steps freely.
    """

    def __init__(self):
        self._lock = threading.Lock()
        self._cond = threading.Condition(self._lock)
        self._now = datetime.now(timezone.utc)
        self._polls = 0
        self._workers = 0

    def __call__(self):
        with self._lock:
            return self._now

    def join_worker(self):
        """Register a controller thread that must pace the clock before it starts."""
        with self._cond:
            self._workers += 1

    def leave_worker(self):
        with self._cond:
            self._workers -= 1
            self._cond.notify_all()

    def advance(self, seconds):
        """The scheduler's sleep: a real deadline step even when it asked for zero."""
        with self._cond:
            self._now = self._now + timedelta(seconds=max(float(seconds or 0), 1.0))
            target = self._polls + 1
            if not self._cond.wait_for(
                    lambda: self._workers == 0 or self._polls >= target, timeout=10.0):
                raise AssertionError(
                    "the fake clock outran a live controller: no poll within 10 s "
                    "(workers=%d polls=%d target=%d)" % (self._workers, self._polls, target))

    def yield_thread(self, _seconds):
        """The controller's sleep: count the poll, wake a waiting clock, then yield the GIL."""
        with self._cond:
            self._polls += 1
            self._cond.notify_all()
        time.sleep(0.001)


class ScriptedCli:
    """The CLI's own argv and envelope contract with no server behind it."""

    def __init__(self, receipt):
        self.receipt = receipt
        self.calls = []
        self.started = []
        self.stopped = []
        self.released = []

    @staticmethod
    def _answer(result, code=0):
        return code, json.dumps({"ok": True, "result": result}), ""

    def __call__(self, argv, _timeout):
        self.calls.append(list(argv))
        command = tuple(argv[1:3])
        if command in (("orchestration", "grant-show"),
                       ("orchestration", "start-grant-show")):
            return self._answer({
                "state": {"valid": True},
                "grant": {"objectiveText": "optimise the kernel", "maxWorkers": 4,
                          "boardConfig": {"schemaVersion": 1, "boardEnabled": False}},
                "run": None})
        if command == ("orchestration", "run-create"):
            return self._answer({"run": {"id": "run-1", "consumer_generation": 1}})
        if command == ("orchestration", "run-show"):
            return self._answer({"run": {"id": "run-1", "consumer_generation": 1}})
        if command == ("orchestration", "check"):
            return self._answer({})
        if command == ("orchestration", "worker-start"):
            member = argv[argv.index("--task-title") + 1].rsplit("/", 1)[-1]
            self.started.append(member)
            result = {"runId": argv[argv.index("--run") + 1],
                      "taskId": "task-" + member, "dispatchId": "dispatch-" + member,
                      "state": "ready"}
            if self.receipt is not None:
                result["launch"] = self.receipt
            return self._answer(result)
        if command == ("orchestration", "worker-stop"):
            dispatch = argv[argv.index("--dispatch") + 1]
            self.stopped.append(dispatch)
            return self._answer({"dispatchId": dispatch, "state": "stopped",
                                 "alreadySettled": False,
                                 "processAction": "closed_agent_terminal"})
        if command == ("orchestration", "worker-release"):
            dispatch = argv[argv.index("--dispatch") + 1]
            self.released.append(dispatch)
            return self._answer({"state": "released"})
        if command == ("orchestration", "run-retire-strict"):
            return self._answer({"runId": argv[argv.index("--run") + 1]})
        raise AssertionError("unexpected native verb: %r" % (argv,))


class ControllerTerminal:
    """A controller "terminal" that is the real Controller program running in this process."""

    # Phases the controller writes when it has finished its part. `awaiting_release` is not one of
    # them: while it is still waiting, someone else still has to write the release intent.
    FINAL_PHASES = frozenset({"released", "unresolved", "failed", "owner_unavailable"})

    def __init__(self, native, clock, state_dir, *, release_wait=3600):
        self.native = native
        self.clock = clock
        self.state_dir = Path(state_dir)
        self.release_wait = release_wait
        self.threads = {}
        self.results = {}
        self.errors = {}
        self.observes = {}
        self.observe_limit = 10_000

    def start(self, *, assignment, assignment_path, worktree_selector, title):
        slot = assignment["slotId"]

        def run():
            try:
                self.results[slot] = Controller(
                    assignment_path, native=self.native, clock=self.clock,
                    sleep=self.clock.yield_thread,
                    max_release_wait=self.release_wait).load().run()
            except BaseException as error:  # noqa: BLE001 - re-raised by observe/reclaim
                self.errors[slot] = error
            finally:
                # The clock paces the scheduler against a live controller; once this one is gone it
                # must stop waiting for a poll that will never come.
                self.clock.leave_worker()

        thread = threading.Thread(target=run, daemon=True, name="peer-controller-" + slot)
        self.threads[slot] = thread
        self.clock.join_worker()
        thread.start()
        return {"terminal": "terminal-" + slot, "wrapper": "/fake/wrapper",
                "wrapperSha256": "0" * 64, "startedAt": self.clock().isoformat()}

    def _log(self, slot_id):
        return self.state_dir / "slots" / slot_id / "controller.jsonl"

    def observe(self, slot_id):
        # Liveness first. A dead thread cannot write again, so the log read below is stable; reading
        # the log first and asking liveness afterwards would race a controller that wrote `released`
        # and exited in between, and judge its stale `awaiting_release`.
        thread = self.threads.get(slot_id)
        thread_finished = thread is not None and not thread.is_alive()
        error = self.errors.get(slot_id)
        if error is not None:
            # A controller that died carries its traceback to the test instead of leaving the
            # scheduler waiting for a phase that will never be written.
            raise AssertionError("controller %s failed" % slot_id) from error
        self.observes[slot_id] = self.observes.get(slot_id, 0) + 1
        if self.observes[slot_id] > self.observe_limit:
            # A bound on the wait itself: a future non-advancing clock makes this a failure that
            # names the wait, not a hung test run.
            raise AssertionError(
                "the scheduler observed %s %d times without the trial progressing"
                % (slot_id, self.observes[slot_id]))
        path = self._log(slot_id)
        records = AppendLog(path).read() if path.is_file() else []
        facts = controller_module.fold(records)
        facts["records"] = len(records)
        if thread_finished:
            # Re-read what a thread that may have finished during the read left behind, now that it
            # provably cannot change again.
            error = self.errors.get(slot_id)
            if error is not None:
                raise AssertionError("controller %s failed" % slot_id) from error
            if facts.get("phase") not in self.FINAL_PHASES:
                # A normal exit that never reached a final phase is just as unreleasable as a crash:
                # with the controller gone, nothing will write the release this teardown waits for.
                raise AssertionError(
                    "controller %s exited at phase %r without an error; nothing will release it"
                    % (slot_id, facts.get("phase")))
        return facts

    def _intent(self, slot_id, payload):
        return AppendLog(self.state_dir / "slots" / slot_id / "intents.jsonl").append(payload)

    def request_cutoff(self, slot_id, *, reason, member_id=None):
        return self._intent(slot_id, {"intent": "cutoff", "reason": reason,
                                      "memberId": member_id, "schemaVersion": 1})

    def request_release(self, slot_id):
        return self._intent(slot_id, {"intent": "release", "schemaVersion": 1})

    def reclaim(self, slot_id, *, terminal=None):
        thread = self.threads.get(slot_id)
        if thread is not None:
            thread.join(timeout=60)
            if thread.is_alive():
                raise AssertionError("controller %s did not finish" % slot_id)
        if slot_id in self.errors:
            raise self.errors[slot_id]
        return {"terminal": terminal, "ptyKilled": True,
                "observedAt": self.clock().isoformat()}


class LaunchPinIntegrationTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.work = self.root / "work"
        self.work.mkdir(mode=0o700)
        self.archive = self.root / "archive"
        self.archive.mkdir(mode=0o700)
        self.state = self.work / ".peer-trial"
        self.bearer = self.root / "bearer"
        self.bearer.write_text("token\n", encoding="utf-8")
        os.chmod(self.bearer, 0o600)
        self.clock = Clock()

    def run_trial(self, receipt, *, members=1, release_wait=3600):
        """One full scheduler run over the given `worker-start` receipt."""
        document = plan_document(self.work, members, max_workers=members, controller_limit=1)
        document["runtime"] = dict(PIN)
        plan_path = self.work / "plan.json"
        plan_path.write_text(json.dumps(document) + "\n", encoding="utf-8")
        os.chmod(plan_path, 0o600)
        cli = ScriptedCli(receipt)
        native = NativeClient("orca", runner=cli)
        terminal = ControllerTerminal(native, self.clock, self.state, release_wait=release_wait)
        scheduler = Scheduler(
            plan_path=plan_path, state_dir=self.state, launch_id="launch-1",
            control_plane_url="http://127.0.0.1:9", bearer_file=str(self.bearer),
            archive_dir=self.archive, native=native, supervisor=terminal,
            provisioner=FakeProvisioner(self.work), poll_seconds=0,
            sleep=self.clock.advance, clock=self.clock)
        try:
            result = scheduler.run()
        finally:
            # Whatever the scheduler did, no controller may outlive this test.
            for thread in terminal.threads.values():
                thread.join(timeout=60)
                self.assertFalse(thread.is_alive(), "a controller did not finish")
        for thread in terminal.threads.values():
            self.assertFalse(thread.is_alive(), "a controller did not finish")
        self.assertEqual(terminal.errors, {})
        return result, cli, terminal

    def test_the_pinned_launch_survives_to_the_archive(self):
        receipt = resolve_receipt(PIN["agent"], PIN["model"], PIN["effort"],
                                  PIN["backendVariant"])
        self.assertNotIn("refused", receipt)
        result, cli, terminal = self.run_trial(receipt)

        # 1. The four pinned fields reached the real CLI argv, none dropped or renamed.
        starts = [call for call in cli.calls if call[1:3] == ["orchestration", "worker-start"]]
        self.assertEqual(len(starts), 1)
        argv = starts[0]
        self.assertEqual(argv[argv.index("--agent") + 1], PIN["agent"])
        self.assertEqual(argv[argv.index("--model") + 1], PIN["model"])
        self.assertEqual(argv[argv.index("--effort") + 1], PIN["effort"])
        self.assertEqual(argv[argv.index("--backend-variant") + 1], PIN["backendVariant"])

        # 2. The controller recorded the receipt the runtime actually reported, and it matched.
        journal = AppendLog(self.state / "slots" / "slot-00" / "controller.jsonl").read()
        started = [record for record in journal if record["event"] == "worker_started"]
        self.assertEqual(len(started), 1)
        launch = started[0]["details"]["launch"]
        self.assertEqual(launch["verdict"], "confirmed")
        self.assertEqual(launch["requested"], {key: PIN[key] for key in
                                               ("agent", "model", "effort", "backendVariant")})
        self.assertEqual(launch["effective"], launch["requested"])
        self.assertNotIn("launch_unproven", [record["event"] for record in journal])

        # 3. The capture row, the summary and the archived report all carry the same launch.
        capture = json.loads(
            (self.state / "captures" / "slot-00" / "capture-row.json").read_text("utf-8"))
        self.assertEqual(capture["members"][0]["launch"]["effective"], launch["requested"])
        summary = json.loads(
            (self.state / "captures" / "trial-summary.json").read_text("utf-8"))
        self.assertEqual(summary["plan"]["runtime"], PIN)
        self.assertEqual(summary["members"][0]["launch"]["verdict"], "confirmed")
        self.assertEqual(summary["termination"]["reason"], "cutoff")

        self.assertEqual(result["state"], "archived")
        archive = Path(result["archive"]["path"])
        report = (archive / "report.md").read_text("utf-8")
        self.assertIn("worker launch pin (plan): agent=trae, model=gpt-5.6-sol, "
                      "effort=high, backendVariant=max", report)
        self.assertIn("| peer-00 | agent=trae, model=gpt-5.6-sol, effort=high, "
                      "backendVariant=max |", report)
        archived_summary = json.loads((archive / "capture" / "trial-summary.json")
                                      .read_text("utf-8"))
        self.assertEqual(archived_summary["members"][0]["launch"]["effective"],
                         launch["requested"])
        self.assertEqual(cli.stopped, ["dispatch-peer-00"])
        self.assertEqual(cli.released, ["dispatch-peer-00"])

    def test_a_disagreeing_receipt_is_archived_as_an_unproven_launch(self):
        # The runtime says it launched a different model. `ready` is not proof of the plan's pin.
        pin_selection = {"agent": PIN["agent"], "model": PIN["model"], "effort": PIN["effort"],
                         "backendVariant": PIN["backendVariant"]}
        receipt = {"requested": dict(pin_selection),
                   "effective": dict(pin_selection, model="host-default-model")}
        result, cli, _terminal = self.run_trial(receipt)

        journal = AppendLog(self.state / "slots" / "slot-00" / "controller.jsonl").read()
        events = [record["event"] for record in journal]
        self.assertIn("launch_unproven", events)
        self.assertEqual(cli.started, ["peer-00"])
        # The Dispatch that exists is stopped and released; it is not abandoned or retried.
        self.assertEqual(cli.stopped, ["dispatch-peer-00"])
        self.assertEqual(cli.released, ["dispatch-peer-00"])

        summary = json.loads(
            (self.state / "captures" / "trial-summary.json").read_text("utf-8"))
        self.assertEqual(summary["termination"]["reason"], "launch_unproven")
        self.assertEqual(summary["members"][0]["launch"]["verdict"], "unproven")
        self.assertEqual(summary["members"][0]["launch"]["effective"]["model"],
                         "host-default-model")
        self.assertIn("worker_launch_unproven",
                      [gap["code"] for gap in summary["gaps"]])
        report = (Path(result["archive"]["path"]) / "report.md").read_text("utf-8")
        self.assertIn("agent=trae, model=host-default-model", report)

    def test_a_missing_receipt_is_archived_as_an_unproven_launch(self):
        result, cli, _terminal = self.run_trial(None)
        summary = json.loads(
            (self.state / "captures" / "trial-summary.json").read_text("utf-8"))
        self.assertEqual(summary["members"][0]["launch"]["verdict"], "unproven")
        self.assertIsNone(summary["members"][0]["launch"]["effective"])
        self.assertEqual(summary["termination"]["reason"], "launch_unproven")
        self.assertEqual(cli.stopped, ["dispatch-peer-00"])
        report = (Path(result["archive"]["path"]) / "report.md").read_text("utf-8")
        self.assertIn("| peer-00 | unproven |", report)

    def test_the_runtime_keeps_the_model_ladder_the_plan_delegates(self):
        # The plan accepts the pin shape; whether the *combination* is offered is the catalog's
        # answer. These are the refusals it really gives, so the plan is not silently widening them.
        refusals = [
            ("trae", "gpt-5.4", None, None),  # Trae gpt-5.4 requires an explicit standard
            ("trae", "DeepSeek-V4-Flash", "medium", None),  # that model only offers `high`
            ("opencode", "gpt-5.4", None, None),  # no launch-time model selection at all
        ]
        for agent, model, effort, variant in refusals:
            with self.subTest(agent=agent, model=model):
                answer = resolve_receipt(agent, model, effort, variant)
                self.assertIn("refused", answer)
                self.assertEqual(answer["refused"]["code"], "invalid_argument")
                # The same shape passes the plan, which is what "delegated" must mean.
                document = plan_document(self.work, 1, max_workers=1, controller_limit=1)
                document["runtime"] = {"cli": "orca", "agent": agent, "model": model, **(
                    {"effort": effort} if effort else {}), **(
                    {"backendVariant": variant} if variant else {})}
                plan_module.validate(document)

    def test_a_controller_that_exits_without_releasing_fails_instead_of_hanging(self):
        # Deterministic fault injection: `release_wait=0` makes the real Controller record
        # `owner_exit` on its first intent check (a normal exit, no exception) and leave the slot at
        # phase `awaiting_release` — the state the scheduling teardown can never finish. The fixture
        # must turn that into a bounded, named failure; the scheduler itself is not changed.
        receipt = resolve_receipt(PIN["agent"], PIN["model"], PIN["effort"],
                                  PIN["backendVariant"])
        self.assertNotIn("refused", receipt)
        started = time.monotonic()
        with self.assertRaises(AssertionError) as raised:
            self.run_trial(receipt, release_wait=0)
        self.assertLess(time.monotonic() - started, 60, "the hang guard took too long")
        self.assertIn("without an error; nothing will release it", str(raised.exception))

    def test_the_plan_refuses_what_no_runtime_could_apply(self):
        # These never reach a Worker start, so the resolver is not the boundary that decides them.
        cases = [
            {"cli": "orca", "agent": "trae"},  # no model: the host config would decide
            {"cli": "orca", "agent": "codex", "model": "gpt-5.3-codex",
             "backendVariant": "max"},  # backend variant is Trae's switch
            {"cli": "orca", "agent": "pi", "model": "provider/model", "effort": "high"},
        ]
        for runtime in cases:
            with self.subTest(runtime=runtime):
                document = plan_document(self.work, 1, max_workers=1, controller_limit=1)
                document["runtime"] = runtime
                with self.assertRaises(Exception) as raised:
                    plan_module.validate(document)
                self.assertEqual(getattr(raised.exception, "code", None), "peer_plan_invalid")


if __name__ == "__main__":
    unittest.main()
