"""M1b closeout (#609): generations projection, hosted integrator, cold-start snapshot.

One whole trial end to end — the real `Scheduler` driving real `Controller`s (through
`RollingFarm`) against scripted native receipts and real git worktrees — with three slots
(one member each), two generations per member, `integration.enabled`, and a fake Board
that serves both the controllers' snapshot reads and the integrator's `patch_summary`
discovery. Every generation's Worker "pushes" a real branch to the shared bare origin and
posts a real `patch_summary`, so `integrator.jsonl`, `generations.v1.json`,
`trial-summary.json` and the gen>=2 prompts are all produced by the production code paths,
not asserted into existence.
"""

import json
import os
import re
from datetime import timedelta
from pathlib import Path
import unittest
from unittest import mock

from peer_swarm import overview as overview_module
from peer_swarm import scheduler as scheduler_module
from peer_swarm import usage as usage_module
from peer_swarm.journal import AppendLog
from peer_swarm.controller_state import SLOT_LOG
from peer_swarm.scheduler import Scheduler

from core.test_peer_integrator import FakeBoard
from core.test_peer_rolling_generation import (
    OriginProvisioner, RollingFarm, RollingFixture, RollingNative, git)
from core.test_peer_runner_scheduler import FakeEvaluator, sha


def patch_body(branch, sha):
    return "branch=%s\nhead_sha=%s\nevidence=offline suite green\n\nnotes\n" % (branch, sha)


class CloseoutNative(RollingNative):
    """`RollingNative` whose every successful `worker-start` also ships the generation.

    The Worker commits one member-unique file on `peer/<member>-g<n>`, pushes it to the
    shared bare origin and posts the `patch_summary` the integrator discovers — the same
    three effects a real Worker produces, in the same order (push first, post second).
    """

    def __init__(self, *, members=3, origin, **kwargs):
        super().__init__(members=members, board=True, **kwargs)
        self.origin = Path(origin)
        self.board_api = FakeBoard(run_id="run-1")
        self.published = []
        # One grant binds at most one Run: the fake answers `grant_show` per grantId and
        # `run_create_granted` mints a distinct Run per grant, like the native server.
        self.grant_runs = {}

    def grant_show(self, grant):
        return {"state": {"valid": True},
                "grant": {"objectiveText": "optimise the kernel",
                          "maxWorkers": 1,
                          "deadline": self.grant_deadline,
                          "boardConfig": {"schemaVersion": 2, "boardEnabled": True,
                                          "membershipPolicy": "rolling_generation_v1"}},
                "run": self.grant_runs.get(grant)}

    def run_create_granted(self, *, objective, grant):
        created = super().run_create_granted(objective=objective, grant=grant)
        run_id = "run-" + str(grant)
        created["run"]["id"] = run_id
        self.grant_runs[grant] = {"id": run_id}
        self.bound_run = {"id": run_id}
        return created

    def board_inspect(self, run, *, cursor=None, limit=None, tag=None, post=None):
        return self.board_api.board_inspect(run, cursor=cursor, limit=limit,
                                            tag=tag, post=post)

    def worker_start(self, **kwargs):
        result = super().worker_start(**kwargs)
        if result.get("state") == "ready":
            self._publish(kwargs, result)
        return result

    def _publish(self, kwargs, result):
        member = kwargs["member"]
        generation = self.seq[member]
        selector = kwargs["worktree"]
        path = selector.split(":", 1)[1] if selector.startswith("path:") else selector
        branch = "peer/%s-g%d" % (member, generation)
        out = "out-%s-g%d.txt" % (member, generation)
        Path(path, out).write_text("work by %s generation %d\n" % (member, generation),
                                   encoding="utf-8")
        git("checkout", "-q", "-b", branch, cwd=path)
        git("add", out, cwd=path)
        git("-c", "user.name=t", "-c", "user.email=t@e",
            "commit", "-qm", "work %s" % branch, cwd=path)
        git("push", "-q", "origin", branch, cwd=path)
        sha = git("rev-parse", "HEAD", cwd=path)
        self.board_api.add(patch_body(branch, sha), author=result["dispatchId"])
        self.published.append({"memberId": member, "generation": generation,
                               "branch": branch, "sha": sha,
                               "dispatchId": result["dispatchId"]})


class CloseoutSchedulerNative:
    """Scheduler-side native: grant reads, board export, and the integrator's discovery."""

    def __init__(self, board):
        self._board = board

    def grant_show(self, grant):
        return {"state": {"valid": True}, "grant": {}, "run": None}

    def board_export(self, run_id, **kwargs):
        return {"pages": {"posts": [], "accesses": []}, "gaps": [],
                "snapshot": None, "final": True}

    def board_inspect(self, run, **kwargs):
        return self._board.board_inspect(run, **kwargs)


def fake_usage(*, run_id, dispatch_id, output_path, config, preserve=None, timeout=60.0):
    """A measured pre-release usage for every Dispatch but one deliberately unknown."""
    if dispatch_id == "d-peer-02-g2":
        return {"final": False, "coverage": "unknown", "state": "unavailable",
                "receipt": None, "gaps": ["usage_source_unavailable"]}
    match = re.search(r"-g(\d+)$", str(dispatch_id))
    generation = int(match.group(1)) if match else 1
    return {"final": False, "coverage": "partial", "state": "preserved_partial",
            "receipt": "receipt-%s" % dispatch_id, "gaps": [],
            "tokens": 100 * generation,
            "observedAt": "2026-01-01T00:00:00+00:00"}


class CloseoutTrialTest(RollingFixture, unittest.TestCase):
    """Three one-member slots, two generations each, integration enabled."""

    def setUp(self):
        super().setUp()
        self.members = ["peer-00", "peer-01", "peer-02"]
        self.groups = ["g0", "g1", "g2"]

    def plan_document(self, *, members=3, max_gen=2, per_gen_ms=4000,
                      cooldown_ms=0, member_ids=None, integration=True):
        document = super().plan_document(
            members=members, max_gen=max_gen, per_gen_ms=per_gen_ms,
            cooldown_ms=cooldown_ms, member_ids=member_ids or self.members)
        for index, member in enumerate(document["members"]):
            member["group"] = self.groups[index]
            member["order"] = 0
            member["grantRef"] = self._grant_file("grant-" + self.groups[index])
        document["limits"]["maxWorkers"] = members
        document["limits"]["controllerLimit"] = members
        # Three controllers do real git work (push, snapshot reads) that the fake clock
        # cannot see; the widest allowed grace window gives their release threads enough
        # scheduler polls to land `released` before `await_release` gives up.
        document["limits"]["stopGraceMs"] = 600_000
        if integration:
            document["integration"] = {
                "enabled": True,
                "remoteUrl": str(self.origin),
                "mainBranch": "main",
                "branchPrefix": "peer/",
                "verifyCommand": ["python3", "-c", "import sys; sys.exit(0)"],
                "verifyTimeoutMs": 5000,
                "verifyLimits": {"cpuSeconds": 30, "memoryBytes": 268435456},
                "mergeStrategy": "rebase_ff_only",
                "maxQueueDepth": 8,
            }
        return document

    def _grant_file(self, grant_id):
        """One start grant per group: a grant binds one Run, so slots cannot share it."""
        document = {"schemaVersion": 1, "kind": "start_grant", "grantId": grant_id,
                    "objectiveText": "optimise the kernel", "maxWorkers": 1,
                    "deadline": (self.clock.now + timedelta(hours=3)).isoformat(),
                    "boardConfig": {"schemaVersion": 2, "boardEnabled": True,
                                    "membershipPolicy": "rolling_generation_v1"}}
        target = self.root / (grant_id + ".json")
        target.write_text(json.dumps(document) + "\n", encoding="utf-8")
        os.chmod(target, 0o600)
        return {"path": str(target), "sha256": sha(target.read_text(encoding="utf-8"))}

    def scheduler_for(self, plan_path, native, farm, provisioner, evaluator=None,
                      **kwargs):
        return Scheduler(
            plan_path=plan_path, state_dir=self.state, launch_id="launch-1",
            control_plane_url=scheduler_module.NATIVE_CONTROL_PLANE,
            bearer_file=None, archive_dir=self.archive,
            native=CloseoutSchedulerNative(native.board_api), supervisor=farm,
            provisioner=provisioner,
            evaluator=FakeEvaluator([]) if evaluator is None else evaluator,
            diff_stat=lambda worktree, **kw: {"files": 0},
            poll_seconds=0.05, sleep=lambda seconds: self.clock.sleep(seconds),
            clock=self.clock, integrator_slack=0.2, **kwargs)

    def trial(self, *, native=None, on_observe=None, evaluator=None, **kwargs):
        document = self.plan_document(**kwargs)
        plan_path = self.write_plan(document)
        native = native or CloseoutNative(
            members=len(self.members), origin=self.origin,
            grant_deadline=(self.clock.now + timedelta(hours=3)).isoformat())
        farm = RollingFarm(native, self.clock)
        farm.on_observe = on_observe
        provisioner = OriginProvisioner(self.origin, self.work)
        scheduler = self.scheduler_for(plan_path, native, farm, provisioner,
                                       evaluator=evaluator)
        # Board lifecycle posts every gen>=2 snapshot must honour: one live claim, one
        # claim a later `retire` closed, and one suggestion a `suggestion_reply` answered.
        board = native.board_api
        claim = board.add("scope=kernel\nttl=600\n",
                          title="claim the kernel", tags=("claim",),
                          author="disp_planner")
        claim["createdAt"] = self.clock.now.isoformat()
        retired = board.add("scope=legacy\nttl=600\n",
                            title="claim legacy", tags=("claim",),
                            author="disp_worker")
        retired["createdAt"] = self.clock.now.isoformat()
        board.add("generation=1\nstatus=done\nnext=-",
                  title="retire legacy", tags=("retire",), author="disp_worker")
        suggestion = board.add("target=src/x.py\nchange=refactor\nevidence=tests pass",
                               title="suggest a refactor", tags=("suggestion",),
                               author="disp_advisor")
        board.add("ref=%s\ndecision=adopt\nreason=agreed" % suggestion["postId"],
                  title="adopt it", tags=("suggestion_reply",),
                  author="disp_planner")
        with mock.patch.object(usage_module, "capture_pre_release",
                               side_effect=fake_usage):
            result = scheduler.run()
        farm.join()
        return result, native, farm, scheduler, provisioner

    # -- evidence helpers -----------------------------------------------------------

    def generations_document(self):
        return json.loads((self.state / overview_module.GENERATIONS_FILE)
                          .read_text(encoding="utf-8"))

    def summary_document(self):
        return json.loads((self.state / "captures" / "trial-summary.json")
                          .read_text(encoding="utf-8"))

    def integrator_journal(self):
        path = self.state / "integrator.jsonl"
        if not path.is_file():
            return []
        return [json.loads(line) for line in
                path.read_text(encoding="utf-8").splitlines() if line.strip()]

    # -- the closeout itself ---------------------------------------------------------

    def test_three_slots_two_generations_integrate_and_project(self):
        result, native, farm, scheduler, provisioner = self.trial()
        self.assertEqual(result["state"], "archived", result)
        self.assertFalse(farm.errors)

        # Three slots ran; every member rotated exactly once; six branches+posts shipped.
        self.assertEqual(len(farm.slot_dirs), 3)
        self.assertEqual(len(native.published), 6)
        for member_id in self.members:
            self.assertEqual([row["generation"] for row in
                              native.starts_for(member_id)], [1, 2])
        self.assertEqual(sorted(p["branch"] for p in native.published),
                         sorted("peer/%s-g%d" % (m, g)
                                for m in self.members for g in (1, 2)))

        # Every pushed branch really landed on the shared origin's main: the merge is a
        # rebase, so main's history names each source sha in its `Peer-Source-Sha` trailer.
        main_log = git("log", "--format=%B", "main", cwd=self.origin)
        for published in native.published:
            self.assertIn("Peer-Source-Sha: " + published["sha"], main_log)

        # generations.v1.json: one row per (slot, member, generation), merge-verified.
        document = self.generations_document()
        self.assertEqual(document["kind"], "peer_trial_generations")
        rows = document["generations"]
        self.assertEqual(len(rows), 6)
        by_key = {(row["slotId"], row["memberId"], row["generation"]): row
                  for row in rows}
        self.assertEqual(len(by_key), 6)
        published_by_dispatch = {p["dispatchId"]: p for p in native.published}
        for row in rows:
            self.assertTrue(row["dispatchId"].startswith("d-"), row)
            published = published_by_dispatch[row["dispatchId"]]
            self.assertEqual(row["branch"], published["branch"])
            self.assertEqual(row["headSha"], published["sha"])
            self.assertEqual(row["mergeStatus"], "merge_ok", row)
            self.assertIsNotNone(row["endedAt"], row)
        slots = sorted({row["slotId"] for row in rows})
        self.assertEqual(len(slots), 3)

        # Usage honesty: five measured rows sum, the one unknown stays a named gap —
        # never folded into a fabricated 0.
        self.assertEqual(document["gaps"], [])
        gen2_peer02 = by_key[(self._slot_for("peer-02"), "peer-02", 2)]
        self.assertIsNone(gen2_peer02["usage"]["tokens"])
        self.assertEqual(gen2_peer02["usage"]["coverage"], "unknown")
        measured = [row["usage"]["tokens"] for row in rows
                    if row["usage"]["tokens"] is not None]
        self.assertEqual(sorted(measured), [100, 100, 100, 200, 200])

        # trial-summary.json carries the generations aggregate.
        summary = self.summary_document()
        generations = summary["generations"]
        self.assertEqual(generations["totalGenerations"], 6)
        self.assertEqual(generations["usage"]["tokens"], 700)
        self.assertEqual(generations["usage"]["coverage"], "partial")
        self.assertEqual(generations["usage"]["generationsWithTokens"], 5)
        self.assertEqual(generations["merge"]["merge_ok"], 6)
        self.assertTrue(any(gap.get("code") == "generation_usage_unmeasured"
                            for gap in generations["gaps"]))

        # The integrator journal is the merge evidence the projection read.
        kinds = [record.get("type") for record in self.integrator_journal()]
        self.assertEqual(kinds.count("patch_summary_enqueued"), 6)
        self.assertEqual(kinds.count("merge_ok"), 6)

        # Drain ordering: `integrator_drained` precedes `quiescent`, which precedes
        # `archived` — no merge evidence can still be moving after quiescence.
        events = [record.get("event") for record in scheduler.journal.records()]
        self.assertLess(events.index("integrator_drained"),
                        events.index("quiescent"))
        self.assertLess(events.index("quiescent"), events.index("archived"))
        self.assertIn("integrator_tick", events)

        # Cold-start snapshot: exactly the three gen>=2 prompts carry it, bounded by
        # coldStartContextMaxBytes, and it names the live claim.
        snapshot_prompts = [prompt for prompt in native.worker_prompts
                            if "# peer board snapshot" in prompt]
        self.assertEqual(len(snapshot_prompts), 3)
        for prompt in snapshot_prompts:
            self.assertIn("gen=2", prompt)
            self.assertIn("## active claims", prompt)
            self.assertIn("post_1", prompt)
            # Lifecycle posts must be honoured: the retired claim and the answered
            # suggestion are already closed, so neither may resurface as active work.
            self.assertNotIn("post_2", prompt)
            self.assertNotIn("post_4", prompt)
            self.assertNotIn("## unanswered suggestions", prompt)
        self.assertEqual(len(native.worker_prompts), 6)
        self.assertEqual(sum(1 for prompt in native.worker_prompts
                             if "# peer board snapshot" not in prompt), 3)
        snapshot_events = [record.get("details", {})
                           for record in self._all_slot_records(farm)
                           if record.get("event") == "cold_start_snapshot"]
        self.assertEqual(len(snapshot_events), 3)
        for details in snapshot_events:
            self.assertEqual(details.get("generation"), 2)
            self.assertLessEqual(details.get("bytes", 1 << 30), 16_384)

    def _slot_for(self, member_id):
        for row in self.generations_document()["generations"]:
            if row["memberId"] == member_id:
                return row["slotId"]
        raise AssertionError("no slot for " + member_id)

    def _all_slot_records(self, farm):
        records = []
        for slot_dir in farm.slot_dirs.values():
            records.extend(AppendLog(Path(slot_dir) / SLOT_LOG).read())
        return records

    # -- drain failure paths ---------------------------------------------------------

    def _run_with_drain(self, drain_tick):
        document = self.plan_document()
        plan_path = self.write_plan(document)
        native = CloseoutNative(members=3, origin=self.origin,
                                grant_deadline=(self.clock.now + timedelta(hours=3)
                                                ).isoformat())
        farm = RollingFarm(native, self.clock)
        provisioner = OriginProvisioner(self.origin, self.work)
        scheduler = self.scheduler_for(plan_path, native, farm, provisioner)
        with mock.patch.object(usage_module, "capture_pre_release",
                               side_effect=fake_usage), \
                mock.patch.object(scheduler_module.Scheduler, "_drain_tick",
                                  side_effect=drain_tick):
            result = scheduler.run()
        farm.join()
        return result, scheduler

    def test_join_timeout_keeps_the_trial_in_stopping(self):
        result, scheduler = self._run_with_drain(
            lambda journal, run_ids, bound: (False, None))
        self.assertEqual(result["state"], "stopping", result)
        events = [record.get("event") for record in scheduler.journal.records()]
        self.assertIn("integrator_drain_incomplete", events)
        self.assertIn("quiescence_unproven", events)
        self.assertNotIn("quiescent", events)
        self.assertNotIn("archived", events)
        details = [record.get("details", {}) for record in scheduler.journal.records()
                   if record.get("event") == "integrator_drain_incomplete"]
        self.assertEqual(details[-1].get("reason"), "tick_unfinished")

    def test_persistent_discovery_gaps_block_quiescence(self):
        result, scheduler = self._run_with_drain(
            lambda journal, run_ids, bound: (
                True, {"gaps": [{"code": "board_inspect_failed"}]}))
        self.assertEqual(result["state"], "stopping", result)
        events = [record.get("event") for record in scheduler.journal.records()]
        self.assertIn("integrator_drain_incomplete", events)
        self.assertNotIn("quiescent", events)
        self.assertNotIn("archived", events)
        reasons = [record.get("details", {}).get("reason")
                   for record in scheduler.journal.records()
                   if record.get("event") == "integrator_drain_incomplete"]
        self.assertEqual(reasons[-1], "drain_incomplete")

    def test_tick_exception_with_stale_pending_count_blocks_quiescence(self):
        # A tick that raises never rewrites integration-status.json, so pendingCount can
        # still read 0 from the last good pass — the drain must judge the outcome itself.
        result, scheduler = self._run_with_drain(
            lambda journal, run_ids, bound: (
                True, {"error": "peer_integrator_exists",
                       "gaps": [{"code": "integrator_tick_failed"}]}))
        self.assertEqual(result["state"], "stopping", result)
        events = [record.get("event") for record in scheduler.journal.records()]
        self.assertIn("integrator_drain_incomplete", events)
        self.assertNotIn("quiescent", events)
        self.assertNotIn("archived", events)

    # -- projection unit coverage ----------------------------------------------------

    def test_cutoff_fallback_and_post_id_merge_join(self):
        """A cutoff-ended generation keeps its final-capture facts; verdicts join by postId.

        The gen-2 bundle was never written (trial cutoff beat the capture), so usage and
        head must come from the slot's member capture — but only because its Dispatch
        matches. The `patch_summary_skipped` record shares the head sha under a different
        postId and must not count; the `merge_ok` reaches the row through the enqueued
        post's `postId` chain even though its `sourceSha` differs from the head.
        """
        slot_dir = self.state / "slots" / "slot-00"
        slot_dir.mkdir(mode=0o700, parents=True)
        log = AppendLog(slot_dir / SLOT_LOG)
        for event, details in (
                ("worker_started", {"memberId": "m1", "dispatchId": "d-m1-g1",
                                    "taskId": "t-m1-g1", "generation": 1}),
                ("completion", {"memberId": "m1", "reason": "completed",
                                "generation": 1, "dispatchId": "d-m1-g1"}),
                ("worker_started", {"memberId": "m1", "dispatchId": "d-m1-g2",
                                    "taskId": "t-m1-g2", "generation": 2}),
                ("cutoff", {"memberId": "m1", "reason": "trial_deadline"})):
            log.append({"event": event, "slotId": "slot-00", "details": details})
        gen1 = self.state / "generations" / "slot-00" / "m1" / "gen-1"
        (gen1 / "git").mkdir(mode=0o700, parents=True)
        (gen1 / "usage.json").write_text(json.dumps(
            {"final": False, "coverage": "exact", "state": "preserved",
             "tokens": 50, "observedAt": "2026-01-01T00:00:00+00:00",
             "gaps": []}), encoding="utf-8")
        head1 = "1" * 40
        (gen1 / "git" / "head.txt").write_text(head1 + "\n", encoding="utf-8")
        head2 = "b" * 40
        source_sha = "a" * 40
        new_main = "c" * 40
        (self.state / "integrator.jsonl").write_text("\n".join([
            json.dumps({"type": "patch_summary_enqueued", "postId": "p1",
                        "runId": "run-x", "seq": 1,
                        "authorDispatchId": "d-m1-g2",
                        "sourceBranch": "peer/m1-g2", "sourceSha": source_sha}),
            json.dumps({"type": "patch_summary_skipped", "postId": "p2",
                        "runId": "run-x", "seq": 2,
                        "sourceBranch": "peer/m1-g2", "sourceSha": head2,
                        "reason": "source_sha_pending"}),
            json.dumps({"type": "merge_ok", "postId": "p1", "runId": "run-x",
                        "seq": 1, "sourceBranch": "peer/m1-g2",
                        "sourceSha": source_sha, "newMainSha": new_main}),
        ]) + "\n", encoding="utf-8")
        captures = {"slot-00": {
            "members": [{"memberId": "m1", "dispatchId": "d-m1-g2",
                         "evidence": {"head": head2}}],
            "usage": {"m1": {"final": False, "coverage": "partial",
                             "state": "preserved_partial", "receipt": "r",
                             "gaps": [], "tokens": 77,
                             "observedAt": "2026-01-01T00:00:00+00:00"}}}}
        document = overview_module.generation_rows(
            plan={"trialId": "t-cut", "members": [{"memberId": "m1", "group": "g0"}]},
            plan_sha256="0" * 64,
            slots=[{"slotId": "slot-00", "members": ["m1"], "group": "g0"}],
            slot_logs={"slot-00": log.read()},
            state_dir=self.state, captures=captures)
        rows = {(row["memberId"], row["generation"]): row
                for row in document["generations"]}
        gen1_row = rows[("m1", 1)]
        self.assertEqual(gen1_row["usage"]["tokens"], 50)
        self.assertEqual(gen1_row["headSha"], head1)
        self.assertEqual(gen1_row["mergeStatus"], "none")
        gen2_row = rows[("m1", 2)]
        self.assertEqual(gen2_row["exitReason"], "trial_deadline")
        self.assertIsNotNone(gen2_row["endedAt"])
        # The missing bundle fell back to the slot capture that names the same Dispatch.
        self.assertEqual(gen2_row["usage"]["tokens"], 77)
        self.assertTrue(gen2_row["usage"]["captured"])
        self.assertEqual(gen2_row["usage"].get("via"), "slot_capture")
        self.assertEqual(gen2_row["headSha"], head2)
        # merge_ok joined through the enqueued postId; the sha-sharing skipped record
        # under a different postId did not overwrite it.
        self.assertEqual(gen2_row["mergeStatus"], "merge_ok")
        self.assertEqual(gen2_row["branch"], "peer/m1-g2")
        self.assertEqual(document["mergeOutcomes"],
                         {"patch_summary_enqueued": 1, "patch_summary_skipped": 1,
                          "merge_ok": 1})


if __name__ == "__main__":
    unittest.main()
