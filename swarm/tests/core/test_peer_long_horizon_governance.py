"""M4b governance (#611): `role: "tester"` dispatch, `silence_guard`, `budget_guard`.

Same D-level harness as `test_peer_rolling_generation` / `test_peer_m1b_closeout`: the real
`Scheduler` drives real `Controller`s through `RollingFarm` against scripted native receipts
and real git worktrees, on the shared fake `Clock`. Three behaviours are exercised end to
end:

* a plan member with `role: "tester"` is dispatched the base prompt plus the tester
  discipline block (which names the merge-queue boundary), while a `builder` member's
  prompt bytes are unchanged;
* `silence_guard` rotates only the member whose generation shows no provable activity —
  local commit or Board post — past `lifecycle.silenceTimeoutMs`, leaving the healthy peer
  in the same Run untouched;
* `budget_guard` sums the captured per-generation `usage.json` rows under
  `budget.maxTokens`, journals 70/90 warnings into `budget-status.json` (which the next
  generation's cold-start snapshot carries), writes `stop.v1.json` at 100%, and counts an
  `unknown`/malformed generation as a named gap — never as 0.
"""

import json
from datetime import timedelta
from pathlib import Path
import re
import shutil
import subprocess
import unittest
from unittest import mock

from peer_swarm import board_protocol
from peer_swarm import plan as plan_module
from peer_swarm import roles as roles_module
from peer_swarm import scheduler as scheduler_module
from peer_swarm import usage as usage_module
from peer_swarm.journal import AppendLog
from peer_swarm.controller_state import SLOT_LOG
from peer_swarm.scheduler import Scheduler

from core.test_peer_integrator import FakeBoard
from core.test_peer_rolling_generation import (
    GIT_ENV, OriginProvisioner, RollingFarm, RollingFixture, RollingNative)
from core.test_peer_runner_scheduler import FakeEvaluator

EXAMPLE_PLAN = (Path(__file__).resolve().parents[2]
                / "examples" / "peer-long-horizon-project.example.json")


class GovernanceNative(RollingNative):
    """`RollingNative` plus the Board read surface the guards and snapshots need."""

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self.board_api = FakeBoard(run_id="run-1")

    def board_inspect(self, run, *, cursor=None, limit=None, tag=None, post=None):
        return self.board_api.board_inspect(run, cursor=cursor, limit=limit,
                                            tag=tag, post=post)


class BoardSchedulerNative:
    """Scheduler-side native with the same Board read surface as the controller's."""

    def __init__(self, board):
        self._board = board

    def grant_show(self, grant):
        return {"state": {"valid": True}, "grant": {}, "run": None}

    def board_export(self, run_id, **kwargs):
        return {"pages": {"posts": [], "accesses": []}, "gaps": [],
                "snapshot": None, "final": True}

    def board_inspect(self, run, **kwargs):
        return self._board.board_inspect(run, **kwargs)


def governance_usage(*, run_id, dispatch_id, output_path, config, preserve=None,
                     timeout=60.0):
    """Measured tokens for gens 1/3/4, a numeric counter on an `unknown` row for gen 2.

    The gen-2 row is the Mentor's exclusion case: `tokens` is a valid integer but
    `coverage: "unknown"` means it must not enter the sum — exactly the M4a `accumulate`
    rule, exercised through the real `usage.json` bundle the capture step wrote.
    """
    match = re.search(r"-g(\d+)$", str(dispatch_id))
    generation = int(match.group(1)) if match else 1
    if generation == 2:
        return {"final": False, "coverage": "unknown", "state": "unavailable",
                "receipt": None, "tokens": 999, "gaps": ["usage_source_unavailable"]}
    return {"final": False, "coverage": "exact", "state": "preserved_partial",
            "receipt": "receipt-%s" % dispatch_id, "gaps": [],
            "tokens": 400, "observedAt": "2026-01-01T00:00:00+00:00"}


class GovernanceTrialTest(RollingFixture, unittest.TestCase):
    """Whole-trial governance scenarios on the rolling-generation harness."""

    def scheduler_for(self, plan_path, native, farm, provisioner, scheduler_native=None):
        board = getattr(native, "board_api", None)
        return Scheduler(
            plan_path=plan_path, state_dir=self.state, launch_id="launch-1",
            control_plane_url=scheduler_module.NATIVE_CONTROL_PLANE,
            bearer_file=None, archive_dir=self.archive,
            native=scheduler_native or BoardSchedulerNative(board),
            supervisor=farm, provisioner=provisioner,
            evaluator=FakeEvaluator([]),
            diff_stat=lambda worktree, **kwargs: {"files": 0},
            poll_seconds=0.05, sleep=lambda seconds: self.clock.sleep(seconds),
            clock=self.clock)

    def run_trial(self, document, *, native=None, on_observe=None,
                  scheduler_native=None):
        """Run one trial from a caller-shaped plan document; returns the usual tuple."""
        plan_path = self.write_plan(document)
        native = native or GovernanceNative(
            members=len(document["members"]),
            grant_deadline=(self.clock.now + timedelta(hours=3)).isoformat())
        farm = RollingFarm(native, self.clock)
        farm.on_observe = on_observe
        provisioner = OriginProvisioner(self.origin, self.work)
        scheduler = self.scheduler_for(plan_path, native, farm, provisioner,
                                       scheduler_native=scheduler_native)
        result = scheduler.run()
        farm.join()
        return result, native, farm, scheduler, provisioner

    # -- the sanitized example ---------------------------------------------------------

    def test_example_plan_validates_and_carries_roles_and_token_budget(self):
        document = json.loads(EXAMPLE_PLAN.read_text(encoding="utf-8"))
        plan = plan_module.validate(document, require_future_deadline=False)
        roles = {member["memberId"]: plan_module.member_role(member)
                 for member in plan["members"]}
        self.assertEqual(roles["tester-1"], "tester")
        self.assertEqual(roles["builder-1"], "builder")
        self.assertEqual(roles["builder-2"], "builder")
        self.assertEqual(roles["builder-3"], "builder")
        self.assertEqual(plan["budget"]["maxTokens"], 8_000_000)
        self.assertEqual(plan["lifecycle"]["mode"], "rolling_generation")
        # The example is sanitized: no real host paths, grant ids or terminal handles.
        text = EXAMPLE_PLAN.read_text(encoding="utf-8")
        for forbidden in ("term_", "run_", "/Users/", "dispatch_"):
            self.assertNotIn(forbidden, text)

    # -- role dispatch ------------------------------------------------------------------

    def test_tester_slot_gets_role_block_builder_prompt_is_untouched(self):
        document = self.plan_document(members=2, max_gen=2,
                                      member_ids=["builder-1", "tester-1"])
        document["members"][1]["role"] = "tester"
        result, native, farm, scheduler, _ = self.run_trial(document)
        self.assertEqual(result["state"], "archived", result)
        self.assertFalse(farm.errors)

        prompts = {}
        for member, prompt in zip(native.worker_starts, native.worker_prompts):
            prompts.setdefault(member, []).append(prompt)
        self.assertEqual(sorted(prompts), ["builder-1", "tester-1"])
        for prompt in prompts["tester-1"]:
            self.assertIn("=== ROLE: tester ===", prompt)
            # The merge-queue boundary is part of the contract, not a suggestion.
            self.assertIn("must NOT post `patch_summary`", prompt)
            self.assertIn("fail` post carrying `repro=", prompt)
        for prompt in prompts["builder-1"]:
            self.assertNotIn("ROLE: tester", prompt)
        # Both members rotated to the cap, so the block rode every generation's prompt.
        self.assertEqual(len(prompts["tester-1"]), 2)
        self.assertEqual(len(prompts["builder-1"]), 2)

    def test_member_prompt_helper_is_deterministic_and_role_scoped(self):
        tester = {"memberId": "t", "role": "tester"}
        builder = {"memberId": "b"}
        unknown = {"memberId": "u", "role": "advisor"}
        prompt = "Do the thing."
        self.assertEqual(roles_module.member_prompt(builder, prompt), prompt)
        self.assertEqual(roles_module.member_prompt(unknown, prompt), prompt)
        self.assertEqual(roles_module.member_prompt({}, prompt), prompt)
        once = roles_module.member_prompt(tester, prompt)
        self.assertEqual(roles_module.member_prompt(tester, prompt), once)
        self.assertTrue(once.startswith(prompt))
        self.assertIn("ROLE: tester", once)

    # -- silence_guard -------------------------------------------------------------------

    def test_silence_guard_rotates_only_the_silent_member(self):
        # The fake clock races: the controller's 1 s poll advances it ~20-100x real time,
        # so the scheduler's first tick that sees a member `started` can already be
        # minutes into its generation. `perGenerationDurationMs` is set far above
        # `silenceTimeoutMs` so duration never beats silence to the rotation even after
        # that head start, and the healthy peer commits often enough (every ~15 fake
        # seconds, well under the 60 s timeout) that its last-activity stamp can never
        # age out.
        document = self.plan_document(members=2, max_gen=2, per_gen_ms=900_000,
                                      member_ids=["peer-00", "peer-01"])
        document["lifecycle"]["silenceTimeoutMs"] = 60_000

        # The fixture's scaffold commit carries a *real* timestamp, which sits in the fake
        # clock's future and would read as perpetual activity — so every generation gets
        # one fake-dated commit first. The fake clock races (the controller's 1 s poll
        # advances it ~20-100x real time, so a stamp read before `git commit` can be minutes
        # stale by the next probe): peer-00 therefore dates its commits an hour *ahead* of
        # the clock — perpetual fresh activity, never silent — while peer-01 commits once
        # per generation at face value and then goes quiet.
        last_commit = {"peer-00": None}
        seeded = set()
        native = GovernanceNative(
            members=2, grant_deadline=(self.clock.now + timedelta(hours=3)).isoformat())

        def commit(dispatch_id, path, *, ahead_seconds=0):
            # `@<epoch> +0000` is git's own date syntax; the ISO form with microseconds
            # is not parsed reliably and silently falls back to a wrong timestamp.
            stamp = "@%d +0000" % int(
                (self.clock.now + timedelta(seconds=ahead_seconds)).timestamp())
            env = dict(GIT_ENV, GIT_AUTHOR_DATE=stamp, GIT_COMMITTER_DATE=stamp)
            (Path(path) / ("pulse-%s.txt" % dispatch_id)).write_text(
                "activity %s\n" % stamp, encoding="utf-8")
            subprocess.run(["git", "add", "-A"], cwd=path, check=True,
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
            subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@e",
                            "commit", "-qm", "pulse"], cwd=path, check=True,
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)

        def on_observe(slot, facts):
            members_state = facts.get("members") or {}
            for member_id, interval in (("peer-00", 15), ("peer-01", None)):
                member_state = members_state.get(member_id) or {}
                dispatch_id = member_state.get("dispatchId")
                if member_state.get("state") != "started" or not dispatch_id:
                    continue
                if interval is None:
                    # peer-01 commits exactly once per generation, then goes quiet.
                    if (member_id, dispatch_id) in seeded:
                        continue
                else:
                    last = last_commit.get(member_id)
                    if last is not None \
                            and self.clock.now - last < timedelta(seconds=interval):
                        continue
                row = next((r for r in native.dispatches
                            if r["dispatchId"] == dispatch_id), None)
                if row is None:
                    continue
                worktree = row["worktree"]
                path = (worktree.split(":", 1)[1] if worktree.startswith("path:")
                        else worktree)
                commit(dispatch_id, path,
                       ahead_seconds=3600 if interval is not None else 0)
                if interval is None:
                    seeded.add((member_id, dispatch_id))
                else:
                    last_commit[member_id] = self.clock.now

        result, native, farm, scheduler, _ = self.run_trial(
            document, native=native, on_observe=on_observe)

        self.assertEqual(result["state"], "archived", result)
        self.assertFalse(farm.errors)

        # peer-01 went silent twice (once per generation) and rotated both times;
        # peer-00 was never judged silent — its commits kept the activity clock fresh,
        # so its two rotations are ordinary `generation_duration` ends instead.
        self.assertEqual([row["generation"] for row in native.starts_for("peer-01")],
                         [1, 2])
        self.assertEqual([row["generation"] for row in native.starts_for("peer-00")],
                         [1, 2])
        rotates = [record.get("details", {}) for record in scheduler.journal.records()
                   if record.get("event") == "silence_rotate_intent"]
        self.assertEqual(len(rotates), 2)
        self.assertTrue(all(row["memberId"] == "peer-01" for row in rotates), rotates)
        self.assertEqual({row["generation"] for row in rotates}, {1, 2})
        ended = [record.get("details", {}) for record in
                 AppendLog(farm.slot_dirs["slot-00"] / SLOT_LOG).read()
                 if record.get("event") == "generation_ended"]
        silent = [row for row in ended if row.get("reason") == "silence_timeout"]
        self.assertEqual(len(silent), 2)
        self.assertTrue(all(row["memberId"] == "peer-01" for row in silent), silent)
        duration = [row for row in ended if row.get("reason") == "generation_duration"]
        self.assertTrue(duration)
        self.assertTrue(all(row["memberId"] == "peer-00" for row in duration), duration)
        # The rotation was a rotation, not a retirement: peer-01's gen-1 Dispatch was
        # captured, released and respawned like a duration-ended generation.
        self.assertIn("generation_respawn_intent",
                      [record.get("event") for record in scheduler.journal.records()])

    def test_silence_guard_fails_safe_when_board_probe_is_unavailable(self):
        """No `board_inspect` on the scheduler native → gap, never a rotation."""
        document = self.plan_document(members=1, max_gen=1, per_gen_ms=600_000,
                                      member_ids=["peer-00"])
        # Long generation + short silence timeout + a deadline far enough out that the
        # scheduler gets ticks while the member is `started` — the probe must run and
        # record its gap on every one of them (deduped to a single gap entry).
        document["lifecycle"]["silenceTimeoutMs"] = 1_000
        document["limits"]["trialDeadlineAt"] = (
            self.clock.now + timedelta(seconds=300)).isoformat()

        class BareNative:
            def grant_show(self, grant):
                return {"state": {"valid": True}, "grant": {}, "run": None}

            def board_export(self, run_id, **kwargs):
                return {"pages": {"posts": [], "accesses": []}, "gaps": [],
                        "snapshot": None, "final": True}

        result, native, farm, scheduler, _ = self.run_trial(
            document, scheduler_native=BareNative())

        self.assertEqual(result["state"], "archived", result)
        rotates = [record for record in scheduler.journal.records()
                   if record.get("event") == "silence_rotate_intent"]
        self.assertEqual(rotates, [])
        self.assertTrue(any(gap.get("code") == "silence_board_probe_unavailable"
                            for gap in scheduler.gaps), scheduler.gaps)

    # -- budget_guard -------------------------------------------------------------------

    def test_budget_guard_thresholds_unknown_gap_and_stop(self):
        document = self.plan_document(members=1, max_gen=5, per_gen_ms=2_000,
                                      member_ids=["peer-00"])
        document["lifecycle"]["silenceTimeoutMs"] = 600_000
        document["budget"]["maxTokens"] = 1_000

        native = GovernanceNative(
            members=1, grant_deadline=(self.clock.now + timedelta(hours=3)).isoformat())
        plan_path = self.write_plan(document)
        farm = RollingFarm(native, self.clock)
        provisioner = OriginProvisioner(self.origin, self.work)
        scheduler = self.scheduler_for(plan_path, native, farm, provisioner)
        with mock.patch.object(usage_module, "capture_pre_release",
                               side_effect=governance_usage):
            result = scheduler.run()
        farm.join()

        self.assertEqual(result["state"], "archived", result)
        self.assertFalse(farm.errors)

        # Captures: g1=400 (40%), g2=unknown/999 (excluded -> still 400), g3=+400 -> 800
        # (80%: warning 70), g4=+400 -> 1200 (120%: warning 90 + stop). Generation 5 is
        # never offered even though maxGenerationsPerSlot allows it.
        self.assertEqual([row["generation"] for row in native.starts_for("peer-00")],
                         [1, 2, 3, 4])
        events = [record.get("event") for record in scheduler.journal.records()]
        warnings = [record.get("details", {}) for record in scheduler.journal.records()
                    if record.get("event") == "budget_guard_warning"]
        self.assertEqual(sorted(row["threshold"] for row in warnings), [70, 90])
        self.assertEqual(warnings[0]["usedTokens"], 800)
        self.assertEqual(warnings[1]["usedTokens"], 1200)
        stops = [record.get("details", {}) for record in scheduler.journal.records()
                 if record.get("event") == "budget_guard_stop"]
        self.assertEqual(len(stops), 1)
        self.assertTrue(stops[0]["stopMarkerWritten"])
        self.assertIn("budget_usage_unknown", events)
        self.assertTrue(any(gap.get("code") == "budget_usage_unknown"
                            for gap in scheduler.gaps), scheduler.gaps)

        # The marker the trial honoured is the same file the scheduler's stop path reads.
        marker = json.loads((self.state / "stop.v1.json").read_text(encoding="utf-8"))
        self.assertEqual(marker["reason"], "budget_exhausted")
        self.assertEqual(marker["source"], "budget_guard")
        self.assertEqual(marker["usedTokens"], 1200)
        self.assertEqual(marker["maxTokens"], 1000)

        # budget-status.json is the cold-start snapshot's budget surface: final state
        # carries both fired warnings, the honest partial coverage and the excluded row.
        status = json.loads((self.state / "budget-status.json").read_text(
            encoding="utf-8"))
        self.assertEqual(status["usedTokens"], 1200)
        self.assertEqual(status["maxTokens"], 1000)
        self.assertEqual(status["coverage"], "partial")
        self.assertEqual(status["generationsCaptured"], 4)
        self.assertEqual(status["generationsUnknown"], 1)
        self.assertEqual(sorted(w["threshold"] for w in status["warnings"]), [70, 90])
        self.assertTrue(status["stopped"])

        # Generation 4's prompt was compiled after the 70% warning landed but before the
        # 90%/stop evaluation, so it carries exactly the warning it inherited.
        prompts = list(native.worker_prompts)
        self.assertEqual(len(prompts), 4)
        self.assertIn("## budget guard", prompts[3])
        self.assertIn("warning=budget_70", prompts[3])
        self.assertNotIn("warning=budget_90", prompts[3])
        self.assertNotIn("## budget guard", prompts[0])

    def test_budget_guard_is_inert_without_max_tokens(self):
        """A v1-style plan (no `budget.maxTokens`) never writes status or warnings."""
        document = self.plan_document(members=1, max_gen=2, per_gen_ms=2_000,
                                      member_ids=["peer-00"])
        self.assertNotIn("maxTokens", document["budget"])
        result, native, farm, scheduler, _ = self.run_trial(document)
        self.assertEqual(result["state"], "archived", result)
        self.assertFalse((self.state / "budget-status.json").exists())
        self.assertFalse((self.state / "stop.v1.json").exists())
        self.assertNotIn("budget_guard_warning",
                         [record.get("event") for record in scheduler.journal.records()])
        # Usage stayed unmeasured-but-honest: no tokens were invented for the guard.
        self.assertFalse(any(gap.get("code") == "budget_usage_unknown"
                             for gap in scheduler.gaps))

    # -- guard internals: the Mentor's revise items, at unit level -----------------------

    def bare_scheduler(self, *, max_tokens=None):
        """A Scheduler built from a plan but never run — for direct guard calls."""
        document = self.plan_document(members=1, max_gen=1, per_gen_ms=1_000,
                                      member_ids=["peer-00"])
        if max_tokens is not None:
            document["budget"]["maxTokens"] = max_tokens
        plan_path = self.write_plan(document)
        native = GovernanceNative(members=1)
        farm = RollingFarm(native, self.clock)
        scheduler = self.scheduler_for(plan_path, native, farm,
                                       OriginProvisioner(self.origin, self.work))
        # `run()` is what normally loads the plan; the guard reads `self.plan` directly.
        scheduler.plan = plan_module.validate(
            json.loads(plan_path.read_text(encoding="utf-8")),
            now=self.clock.now, require_future_deadline=False)
        return scheduler

    def usage_file(self, generation, content):
        directory = (self.state / "generations" / "slot-00" / "peer-00"
                     / ("gen-%d" % generation))
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        path = directory / "usage.json"
        path.write_text(content if isinstance(content, str)
                        else json.dumps(content), encoding="utf-8")
        return path

    def test_budget_aggregate_coverage_is_exact_partial_or_unknown(self):
        scheduler = self.bare_scheduler()
        # A measured zero is a real row; partial counts its tokens; unknown coverage,
        # malformed JSON and a non-object row are all gaps — never silent zeros.
        self.usage_file(1, {"coverage": "exact", "tokens": 0})
        self.usage_file(2, {"coverage": "partial", "tokens": 50})
        self.usage_file(3, {"coverage": "unknown", "tokens": 999})
        self.usage_file(4, "{not json")
        self.usage_file(5, [1, 2, 3])
        aggregate = scheduler._usage_aggregate()
        self.assertEqual(aggregate["tokens"], 50)
        self.assertEqual(aggregate["captured"], 5)
        self.assertEqual(len(aggregate["gaps"]), 3)
        self.assertEqual(aggregate["coverage"], "partial")
        # Only unmeasured rows -> unknown coverage AND a null total: 0 would claim a
        # measured zero-spend that never happened.
        shutil.rmtree(self.state / "generations")
        self.usage_file(1, {"coverage": "unknown", "tokens": 999})
        self.usage_file(2, {"coverage": "unknown"})
        aggregate = scheduler._usage_aggregate()
        self.assertIsNone(aggregate["tokens"])
        self.assertEqual(aggregate["coverage"], "unknown")
        # Every row exact -> exact; a lone measured zero is a real 0, not null.
        shutil.rmtree(self.state / "generations")
        self.usage_file(1, {"coverage": "exact", "tokens": 0})
        aggregate = scheduler._usage_aggregate()
        self.assertEqual(aggregate["tokens"], 0)
        self.assertEqual(aggregate["coverage"], "exact")
        self.usage_file(2, {"coverage": "exact", "tokens": 10})
        aggregate = scheduler._usage_aggregate()
        self.assertEqual(aggregate["tokens"], 10)
        self.assertEqual(aggregate["coverage"], "exact")

    def test_budget_stop_write_failure_never_latches_and_retries(self):
        scheduler = self.bare_scheduler(max_tokens=100)
        self.usage_file(1, {"coverage": "exact", "tokens": 200})
        journal = FakeJournal()
        with mock.patch.object(scheduler_module, "publish_new",
                               side_effect=OSError("denied")):
            # The cap is exhausted so respawn offers stop, but the stop itself is NOT
            # journaled: an unproven marker must not read as a completed cutoff.
            self.assertTrue(scheduler._service_budget_guard(journal))
            self.assertTrue(scheduler._service_budget_guard(journal))
        events = [record["event"] for record in journal.records()]
        self.assertNotIn("budget_guard_stop", events)
        self.assertEqual(events.count("budget_stop_write_failed"), 1)
        self.assertFalse((self.state / "stop.v1.json").exists())
        self.assertTrue(any(gap.get("code") == "budget_stop_write_failed"
                            for gap in scheduler.gaps), scheduler.gaps)
        # Once the write succeeds the stop latches exactly once and stays latched.
        self.assertTrue(scheduler._service_budget_guard(journal))
        stops = [record for record in journal.records()
                 if record["event"] == "budget_guard_stop"]
        self.assertEqual(len(stops), 1)
        self.assertTrue(stops[0]["details"]["stopMarkerWritten"])
        marker = json.loads((self.state / "stop.v1.json").read_text(encoding="utf-8"))
        self.assertEqual(marker["reason"], "budget_exhausted")
        self.assertTrue(scheduler._service_budget_guard(journal))
        self.assertEqual(len([r for r in journal.records()
                              if r["event"] == "budget_guard_stop"]), 1)

    def test_budget_guard_unmeasured_is_null_never_zero(self):
        """All-unknown usage -> usedTokens null, coverage unknown, no threshold, no stop.

        The cold-start snapshot must render the same honesty: `tokens=unknown`, never
        `tokens=0/...`. A measured zero (`exact`, tokens 0) is the distinct opposite case.
        """
        scheduler = self.bare_scheduler(max_tokens=100)
        self.usage_file(1, {"coverage": "unknown", "tokens": 999})
        self.usage_file(2, {"coverage": "unknown"})
        journal = FakeJournal()
        self.assertFalse(scheduler._service_budget_guard(journal))
        status = json.loads((self.state / "budget-status.json").read_text(
            encoding="utf-8"))
        self.assertIsNone(status["usedTokens"])
        self.assertEqual(status["coverage"], "unknown")
        self.assertEqual(status["warnings"], [])
        self.assertFalse(status["stopped"])
        self.assertFalse((self.state / "stop.v1.json").exists())
        self.assertNotIn("budget_guard_warning",
                         [r["event"] for r in journal.records()])
        self.assertNotIn("budget_guard_stop", [r["event"] for r in journal.records()])
        snapshot = board_protocol.compile_onboarding_snapshot(
            posts=[], budget=status, max_bytes=16_384,
            now=self.clock.now)
        self.assertIn("tokens=unknown/100", snapshot)
        self.assertNotIn("tokens=0", snapshot)

        # Measured zero: exact coverage with tokens 0 -> usedTokens 0, coverage exact,
        # still no threshold and no stop (0 < 100).
        shutil.rmtree(self.state / "generations")
        self.usage_file(1, {"coverage": "exact", "tokens": 0})
        scheduler._budget_status_key = None
        self.assertFalse(scheduler._service_budget_guard(journal))
        status = json.loads((self.state / "budget-status.json").read_text(
            encoding="utf-8"))
        self.assertEqual(status["usedTokens"], 0)
        self.assertEqual(status["coverage"], "exact")
        snapshot = board_protocol.compile_onboarding_snapshot(
            posts=[], budget=status, max_bytes=16_384,
            now=self.clock.now)
        self.assertIn("tokens=0/100", snapshot)
        self.assertIn("coverage=exact", snapshot)

    def test_budget_stop_never_overwrites_a_standing_marker(self):
        scheduler = self.bare_scheduler(max_tokens=100)
        self.usage_file(1, {"coverage": "exact", "tokens": 200})
        marker = self.state / "stop.v1.json"
        marker.write_text('{"reason": "operator_stop"}\n', encoding="utf-8")
        journal = FakeJournal()
        self.assertTrue(scheduler._service_budget_guard(journal))
        stops = [record for record in journal.records()
                 if record["event"] == "budget_guard_stop"]
        self.assertEqual(len(stops), 1)
        self.assertTrue(stops[0]["details"]["competingMarker"])
        self.assertFalse(stops[0]["details"]["stopMarkerWritten"])
        self.assertEqual(marker.read_text(encoding="utf-8"),
                         '{"reason": "operator_stop"}\n')

    def test_silence_board_probe_degrades_on_malformed_pages(self):
        """Every unverifiable Board shape is a gap, never evidence of silence."""
        scheduler = self.bare_scheduler()
        slot = {"slotId": "slot-00"}
        observation = {"runId": "run-1"}
        candidates = [{"memberId": "peer-00", "generation": 1,
                       "state": {"dispatchId": "d-1"}}]

        class BoardStub:
            def __init__(self, payload):
                self.payload = payload
                self.calls = 0

            def board_inspect(self, run, *, cursor=None, limit=None,
                              tag=None, post=None):
                self.calls += 1
                if isinstance(self.payload, list):
                    return self.payload.pop(0)
                return self.payload

        malformed = [
            "junk",                                     # non-dict envelope
            {},                                         # no page
            {"page": {}},                               # no posts/hasMore
            {"page": {"posts": "nope", "hasMore": False}},
            {"page": {"posts": [], "hasMore": "yes"}},  # hasMore not a bool
            {"page": {"posts": [{"seq": 1}], "hasMore": False}},  # no author
            {"page": {"posts": [{"authorDispatchId": "d-1",
                                 "createdAt": "garbage"}],
                      "hasMore": False}},               # wanted author, bad date
            {"page": {"posts": [], "hasMore": True}},   # hasMore, no nextSince
            {"page": {"posts": ["junk"], "hasMore": False}},
        ]
        for payload in malformed:
            scheduler.native = BoardStub(payload)
            self.assertIsNone(
                scheduler._silence_board_posts(FakeJournal(), slot, observation,
                                               candidates), payload)
        self.assertTrue(any(gap.get("code") == "silence_board_probe_failed"
                            for gap in scheduler.gaps), scheduler.gaps)

        # An empty page that still claims hasMore is not the end of the Board: the
        # probe follows nextSince, and only a hasMore=false tail completes the view.
        scheduler.gaps.clear()
        scheduler._silence_probe_gaps.clear()
        stub = BoardStub([{"page": {"posts": [], "nextSince": 5, "hasMore": True}},
                          {"page": {"posts": [], "nextSince": 5,
                                    "hasMore": False}}])
        scheduler.native = stub
        self.assertEqual(
            scheduler._silence_board_posts(FakeJournal(), slot, observation,
                                           candidates), {})
        self.assertEqual(stub.calls, 2)

        # A well-formed page yields the candidate's latest post instant.
        stub = BoardStub({"page": {"posts": [
            {"authorDispatchId": "d-1",
             "createdAt": "2026-01-01T00:00:00+00:00"},
            {"authorDispatchId": "other",
             "createdAt": "not-a-date"}],   # irrelevant author's date is never read
            "hasMore": False}})
        scheduler.native = stub
        posts = scheduler._silence_board_posts(FakeJournal(), slot, observation,
                                               candidates)
        self.assertIsNotNone(posts)
        self.assertEqual(posts["d-1"].isoformat(), "2026-01-01T00:00:00+00:00")

    def test_silence_git_probe_malformed_date_is_a_gap(self):
        scheduler = self.bare_scheduler()
        scheduler.bindings = {"peer-00": {"path": str(self.origin)}}
        finished = subprocess.CompletedProcess(args=[], returncode=0,
                                               stdout=b"not-a-date\n",
                                               stderr=b"")
        with mock.patch.object(scheduler_module.subprocess, "run",
                               return_value=finished):
            self.assertEqual(scheduler._member_last_commit("peer-00"), "gap")
        # A real commit date parses; a missing binding is unverifiable too.
        self.assertIsNotNone(scheduler._member_last_commit("peer-00"))
        scheduler.bindings = {}
        self.assertEqual(scheduler._member_last_commit("peer-00"), "gap")


class FakeJournal:
    """The `records()`/`append()` surface `_service_budget_guard` needs."""

    def __init__(self):
        self._records = []

    def records(self):
        return list(self._records)

    def append(self, *, state, event, details=None, **_kwargs):
        self._records.append({"state": state, "event": event,
                              "details": details or {}})


if __name__ == "__main__":
    unittest.main()
