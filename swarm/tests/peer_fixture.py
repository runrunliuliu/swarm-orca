"""Shared Peer-trial test fixtures: scripted native, farm, provisioner and evaluator doubles.

These lived inside `core/test_peer_runner_scheduler.py` and were imported from it by five sibling
modules, which coupled every one of those suites to the scheduler test: an unrelated change to the
scheduler test pulled them all into its blast radius. They live at the `tests/` top level, beside
`offline_env.py`, so `PYTHONPATH=tests` resolves `peer_fixture` for every area without importing a
test module as a library.
"""

import json
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
import subprocess

from peer_swarm import plan as plan_module
from peer_swarm.native import NativeOutcomeUnknown


def sha(text):
    return plan_module.digest(text.encode("utf-8"))


# The evaluator fixture's synthetic baseline: the same bytes the real adapter's edit surface and the
# harness are written against, so an end-to-end test edits a candidate that can actually be scored.
EVALUATOR_FIXTURE = Path(__file__).resolve().parent / "fixtures" / "peer-evaluator"
SCAFFOLD_FILE = "src/kernel.py"
SCAFFOLD_KERNEL = (EVALUATOR_FIXTURE / "baseline" / SCAFFOLD_FILE).read_text(encoding="utf-8")


def grant_document(grant_id, objective="optimise the kernel", members=1, board=False):
    return {"schemaVersion": 1, "kind": "start_grant", "grantId": grant_id,
            "objectiveText": objective, "maxWorkers": members,
            "boardConfig": {"schemaVersion": 1, "boardEnabled": board}}


def write_grant(root, grant_id, *, members=1, board=False):
    target = root / ("grant-%s.json" % grant_id)
    target.write_text(json.dumps(grant_document(grant_id, members=members, board=board)) + "\n",
                      encoding="utf-8")
    os.chmod(target, 0o600)
    return {"path": str(target), "sha256": sha(target.read_text(encoding="utf-8"))}


def plan_document(root, peers, *, max_workers=4, controller_limit=2, board=False,
                  deadline=None, groups=None, evaluator=None):
    prompt = "Optimise the kernel."
    repo, head = scaffold_repo(root)
    members = []
    for index in range(peers):
        group = groups[index] if groups else "g%02d" % index
        members.append({"memberId": "peer-%02d" % index, "group": group, "order": 0,
                        "grantRef": write_grant(root, "grant-%02d" % index, board=board)})
    return {
        "schemaVersion": 1,
        "trialId": "trial-16",
        "task": {"prompt": prompt, "promptSha256": sha(prompt)},
        "runtime": {"cli": "orca", "agent": "trae", "model": "gpt-5.6-sol"},
        # A real pinned commit, because a plan that declares an evaluator makes the scheduler copy
        # this scaffold (`git archive`) and the evaluator pin it.
        "baseline": {"repo": str(repo), "baseSha": head, "scaffoldSha": head},
        "members": members,
        "limits": {"maxWorkers": max_workers, "controllerLimit": controller_limit,
                   "launchSkewMs": 30_000, "startupTimeoutMs": 120_000,
                   "perWorkerDurationMs": 900_000,
                   "trialDeadlineAt": deadline or (
                       datetime.now(timezone.utc) + timedelta(hours=1)).isoformat(),
                   "stopGraceMs": 30_000, "evaluatorDrainMs": 60_000},
        "budget": {"maxSubmissions": 12},
        "board": {"enabled": board},
        "evaluator": evaluator,
        "selection": {"direction": "maximize",
                      "tieBreak": ["earliestAccepted", "candidateSha256"]},
    }


def init_repo(path, *, files=None):
    path.mkdir(parents=True, exist_ok=True)
    env = {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@e", "GIT_COMMITTER_NAME": "t",
           "GIT_COMMITTER_EMAIL": "t@e", "PATH": os.environ.get("PATH", "")}
    subprocess.run(["git", "init", "-q"], cwd=path, check=True, env=env)
    for relative, payload in (files or {}).items():
        target = Path(path) / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(payload, encoding="utf-8")
    subprocess.run(["git", "add", "-A"], cwd=path, check=True, env=env)
    subprocess.run(["git", "commit", "-q", "--allow-empty", "-m", "scaffold"], cwd=path,
                   check=True, env=env)


def git_head(path):
    return subprocess.run(["git", "rev-parse", "HEAD"], cwd=path, check=True,
                          stdout=subprocess.PIPE).stdout.decode().strip()


def scaffold_repo(root):
    """One committed scaffold per test root, shared by every plan document built from it."""
    repo = Path(root) / "scaffold"
    if not (repo / ".git").exists():
        init_repo(repo, files={SCAFFOLD_FILE: SCAFFOLD_KERNEL})
    return repo, git_head(repo)


class FakeNative:
    def __init__(self, *, valid_grants=None):
        self.valid_grants = valid_grants or {}
        self.calls = []

    def grant_show(self, grant):
        self.calls.append(("grant_show", grant))
        return {"state": {"valid": self.valid_grants.get(grant, True)},
                "grant": {}, "run": None}


class Farm:
    """Scripted native controllers: one phase per started slot."""

    def __init__(self, *, finish_after=2, clock=None, on_observe=None):
        self.started = []
        self.members = {}
        self.phases = {}
        self.cutoffs = []
        self.releases = []
        self.reclaims = []
        self._seen = {}
        self.finish_after = finish_after
        self.release_gaps = set()
        self.ignore_cutoff = False
        self.reclaim_gaps = set()
        self.max_workers = 0
        self.max_controllers = 0
        self._clock = clock or (lambda: datetime.now(timezone.utc))
        self.unknown = set()
        self.terminations = {}
        # Per-member launch receipt the real controller journal would carry; absent means unproven.
        self.launches = {}
        # Observation hook for a test that has to act *while* the trial runs (for example a Worker
        # submitting a candidate); it sees the same observation the scheduler just read.
        self.on_observe = on_observe

    def start(self, *, assignment, assignment_path, worktree_selector, title):
        slot = assignment["slotId"]
        if slot in self.unknown:
            raise NativeOutcomeUnknown("peer_native_outcome_unknown", reason="test_timeout")
        self.started.append(slot)
        self.members[slot] = [member["memberId"] for member in assignment["members"]]
        self.phases[slot] = "running"
        self.max_workers = max(self.max_workers,
                               sum(len(self.members[key]) for key in self.phases
                                   if self.phases[key] != "released"))
        self.max_controllers = max(self.max_controllers,
                                   len([key for key, phase in self.phases.items()
                                        if phase not in ("released",)]))
        return {"terminal": "term-" + slot, "wrapper": "/fake/wrapper",
                "wrapperSha256": "0" * 64, "startedAt": self._clock().isoformat()}

    def seen(self, slot):
        return self._seen.get(slot, 0)

    def observe(self, slot):
        if self.phases.get(slot) == "running":
            self._seen[slot] = self._seen.get(slot, 0) + 1
            if self._seen[slot] >= self.finish_after:
                self.phases[slot] = "awaiting_release"
        phase = self.phases.get(slot, "prepared")
        released = ({member: {"state": "released"} for member in self.members.get(slot, [])}
                    if phase in ("released", "unresolved") else {})
        observation = {"phase": phase, "runId": "run-" + slot,
                       "members": {member: {"dispatchId": "d-" + member, "state": "stopped",
                                             "launch": self.launches.get(member)}
                                   for member in self.members.get(slot, [])},
                       "released": released, "gaps": [],
                       "termination": self.terminations.get(slot, "unknown")}
        if self.on_observe is not None:
            self.on_observe(slot, observation)
        return observation

    def request_cutoff(self, slot, *, reason, member_id=None):
        self.cutoffs.append((slot, reason))
        if self.ignore_cutoff:
            return
        if self.phases.get(slot) in ("running", None):
            self.phases[slot] = "awaiting_release"

    def request_release(self, slot):
        self.releases.append(slot)
        self.phases[slot] = "unresolved" if slot in self.release_gaps else "released"

    def reclaim(self, slot, *, terminal=None):
        self.reclaims.append((slot, terminal))
        if slot in self.reclaim_gaps:
            raise NativeOutcomeUnknown("peer_native_outcome_unknown", reason="test_timeout")
        return {"terminal": terminal, "ptyKilled": True,
                "observedAt": self._clock().isoformat()}


class FakeProvisioner:
    def __init__(self, root):
        self.root = root

    def verify_baseline(self, base_sha, scaffold_sha):
        return {"repo": str(self.root)}

    def provision(self, members, *, scaffold_sha):
        rows = []
        for member in members:
            path = self.root / "worktrees" / member["memberId"]
            init_repo(path, files={SCAFFOLD_FILE: SCAFFOLD_KERNEL})
            head = git_head(path)
            rows.append({"memberId": member["memberId"], "group": member["group"],
                         "path": str(path), "selector": "path:" + str(path),
                         "head": head, "state": "created",
                         "manifestSha256": "0" * 64})
        return {"worktrees": rows, "manifest": {"sha256": "0" * 64, "entries": 1},
                "root": str(self.root)}


class FakeEvaluator:
    """The trusted service's document shapes, without a store or a child process.

    `archive_summary` keeps the shape the evaluator itself returns; the mutation verbs record what the
    scheduler asked for, which is what the wiring assertions are about (the real store is exercised
    end-to-end in `test_peer_evaluator_wiring.py`).
    """

    def __init__(self, rows, *, direction="maximize"):
        self.rows = rows
        self.direction = direction
        # The controller needs a store directory and a config *file* to hand each Worker; a fake
        # handle names them without a store behind them (nothing in the fake dispatch reads them).
        self.root = Path("/fake/evaluator-store")
        self.config_path = "/fake/evaluator-config.json"
        self.calls = []
        self.registrations = []
        self.run_bindings = []
        self.cutoffs = []
        self.drains = []
        self.recoveries = 0

    def register_trial(self, *, trial_id, members, cutoff_at, baseline_root, candidate_roots,
                       run_id=None):
        self.registrations.append({"trialId": trial_id, "members": list(members),
                                   "cutoffAt": cutoff_at, "baselineRoot": baseline_root,
                                   "candidateRoots": dict(candidate_roots), "runId": run_id})
        return {"ok": True, "replayed": len(self.registrations) > 1, "bound": False,
                "trial": {"trialId": trial_id, "runId": run_id, "runs": {},
                          "members": sorted(members), "cutoffAt": cutoff_at,
                          "baselineHash": "0" * 64,
                          "adapter": {"name": "mls-bench", "version": 1},
                          "configHash": "1" * 64,
                          "registeredAt": "2026-01-01T00:00:00+00:00"}}

    def bind_run(self, *, trial_id, run_id, members):
        self.run_bindings.append({"trialId": trial_id, "runId": run_id,
                                  "members": list(members)})
        return {"ok": True, "replayed": False, "runId": run_id, "members": sorted(members),
                "runs": {run_id: sorted(members)}}

    def cutoff(self, *, trial_id, reason, member_id=None):
        self.cutoffs.append({"trialId": trial_id, "reason": reason, "memberId": member_id})
        return {"ok": True, "replayed": False, "scope": "trial" if member_id is None else
                "member", "memberId": member_id,
                "cutoff": {"cutoffAt": "2026-01-01T00:00:00+00:00", "reason": reason}}

    def drain(self, *, max_items=None, reason="drain"):
        self.drains.append(reason)
        return {"ok": True, "processed": [], "queue": {"members": {}}}

    def recover(self):
        self.recoveries += 1
        return {"ok": True, "requeued": [], "unknown": [], "already": [],
                "queue": {"members": {}}}

    def archive_summary(self, *, trial_id):
        self.calls.append(trial_id)
        return {
            "schemaVersion": 1,
            "trial": {"trialId": trial_id, "runId": "run-slot-00", "members": ["peer-00"],
                      "runs": {"run-slot-00": ["peer-00"]},
                      "cutoffAt": "2030-01-01T00:00:00+00:00", "baselineHash": "0" * 64,
                      "adapter": {"name": "mls-bench", "version": 1},
                      "configHash": "1" * 64,
                      "registeredAt": "2026-01-01T00:00:00+00:00"},
            "rule": {"direction": self.direction,
                     "tieBreak": ["earliestAccepted", "candidateSha256"]},
            "submissions": self.rows,
            "selection": None,
            "hidden": None,
        }
