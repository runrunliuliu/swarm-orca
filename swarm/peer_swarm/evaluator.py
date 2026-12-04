"""Versioned evaluator protocol: submit / status / result / cutoff / selection.

The trusted process stores results and hidden material; it never imports submitted code. A
submission is bound to (trial, run, member, request) and its candidate bytes are hashed and copied
into the store **before** it is queued. Evaluation reads the stored copy, rebuilds the candidate
from the pinned baseline, re-checks the edit surface, and runs the adapter harness in a separate
process (`peer_swarm.runner`).

Store layout (one private root, mode 0700):

```
trial.json                              registered roster, cutoff, baseline hash, roots
bindings.json                           run -> members (one trial, one Run per group)
baseline.json, baseline/<path>          pinned clean scaffold, read back and re-hashed
requests/<member>/<request>.json         idempotency: request -> submission + manifest hash
submissions/<id>/submission.json          immutable admission record
submissions/<id>/files/<path>             candidate bytes exactly as submitted
submissions/<id>/result.json              immutable result (outcome, score, process evidence)
runs/<id>/                                per-evaluation sandbox + reconstructed repo
selection.json                            frozen preselection (written by freeze_selection)
hidden.json                               hidden scores; never changes the preselection
cutoff.json                               early cutoff records (trial-scoped and per member)
events.jsonl                              append-only accepted/queued/started/finished timeline
```

A Worker-facing reply contains its own submission's score/outcome, never another member's rows and
never harness output (which may name hidden tests). `drain`, `archive_summary` and the result files
are controller-facing evidence.
"""

import json
import os
import re
import secrets
import shutil
import stat
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path

from coordinator_io import (canonical, digest, fsync_dir, publish_new, replace_json,
                            timestamp, write_new)

from . import PROTOCOL_VERSION, candidate, runner
from . import config as config_module
from .errors import Refusal, refuse
from .queue import FairQueue

_IDENTIFIER = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")
_SUBMISSION = re.compile(r"^sub-[0-9a-f]{24}$")
_MAX_CLAIM_BYTES = 4096
_REQUEST_FIELDS = ("schemaVersion", "trialId", "runId", "memberId", "requestId", "files",
                   "candidateSha256", "claimed")


def _identifier(value, code, field):
    if not isinstance(value, str) or not _IDENTIFIER.match(value):
        refuse(code, field=field)
    return value


def _stamp(seconds):
    return datetime.fromtimestamp(seconds, timezone.utc).isoformat()


def _illegal_time(value, code):
    try:
        parsed = timestamp(value)
    except (TypeError, ValueError):
        refuse(code, field="cutoffAt")
    return _stamp(parsed.timestamp())


def _private_root(value):
    if not isinstance(value, (str, os.PathLike)) or not os.fspath(value):
        refuse("evaluator_root_invalid", reason="path_required")
    target = Path(os.fspath(value))
    if not target.is_absolute() or not target.exists():
        refuse("evaluator_root_invalid", reason="existing_absolute_directory_required")
    if target.is_symlink():
        refuse("evaluator_root_insecure", reason="symlink_not_allowed")
    target = target.resolve(strict=True)
    info = target.stat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
        refuse("evaluator_root_insecure", reason="owned_directory_required")
    if stat.S_IMODE(info.st_mode) & 0o077:
        refuse("evaluator_root_insecure", reason="owner_only_mode_required")
    return target


def _read_json(target):
    with open(target, "rb") as stream:
        return json.loads(stream.read().decode("utf-8"))


def _write_once(target, value):
    """Immutable record: the first writer wins; a second write is reported, not retried."""
    try:
        publish_new(target, value)
    except FileExistsError:
        return False
    return True


def public_reason(result):
    """Public-facing reason. An `invalid` reason is the harness's own text and may name hidden
    material, so it is replaced with a fixed label; the raw reason stays in the result record.

    Every surface that leaves the evaluator store (a Worker-facing `result`, the control-plane
    Overview projection) goes through this; `archive_summary` keeps the raw text on purpose.
    """
    if result.get("outcome") == "invalid":
        return "harness_reported_invalid"
    return result.get("reason")


class Evaluator:
    def __init__(self, root, *, config, adapter, clock=time.time, config_path=None):
        self.root = _private_root(root)
        # The config file path is recorded, never read again here: a Worker-facing client needs a
        # *file* to construct the same adapter, and inventing one from the pinned config document
        # would be a different act of trust.
        self.config_path = None if config_path is None else str(Path(config_path).resolve())
        self.config = config_module.validate(config)
        if self.config["cpuAffinity"] is not None:
            unavailable = sorted(set(self.config["cpuAffinity"]) - set(os.sched_getaffinity(0)))
            if unavailable:
                refuse("evaluator_config_invalid", field="cpuAffinity",
                       reason="cpu_not_available", unavailable=unavailable)
        self.adapter = adapter
        self._clock = clock
        described = adapter.describe()
        if (described["name"], described["version"]) != (
                self.config["adapter"]["name"], self.config["adapter"]["version"]):
            refuse("evaluator_adapter_mismatch", adapter=described,
                   configured=self.config["adapter"])
        if described["direction"] != self.config["score"]["direction"]:
            refuse("evaluator_score_direction_mismatch", direction=described["direction"],
                   configured=self.config["score"]["direction"])
        self.adapter_config = adapter.validate(self.config["adapterConfig"])
        self.config_hash = config_module.config_hash(self.config)
        self.queue = FairQueue(
            max_queue_depth=self.config["queue"]["maxQueueDepth"],
            max_outstanding_per_member=self.config["queue"]["maxOutstandingPerMember"])
        self._baseline_cache = None

    # -- time -----------------------------------------------------------------------------

    def _now(self):
        return _stamp(self._clock())

    def _epoch(self):
        return float(self._clock())

    # -- trial registration ---------------------------------------------------------------

    def register_trial(self, *, trial_id, members, cutoff_at, baseline_root, candidate_roots,
                       run_id=None):
        """Pin the trial, and optionally the single Run it is registered with.

        A trial is one plan but not necessarily one Run: with Board OFF every member is its own
        group, so the Run owners create their Runs *after* the trial starts. Registration therefore
        pins what exists before any Worker does — roster, cutoff, pinned baseline, candidate roots —
        and `bind_run` records each Run as its controller reports it. `run_id` is the single-Run
        spelling for a Board-ON trial; it binds that Run at registration.
        """
        trial_id = _identifier(trial_id, "evaluator_trial_invalid", "trialId")
        if run_id is not None:
            run_id = _identifier(run_id, "evaluator_trial_invalid", "runId")
        if not isinstance(members, list) or not members:
            refuse("evaluator_trial_invalid", field="members")
        members = [_identifier(member, "evaluator_trial_invalid", "memberId")
                   for member in members]
        if len(set(members)) != len(members):
            refuse("evaluator_trial_invalid", reason="duplicate_member")
        if not isinstance(candidate_roots, dict) or set(candidate_roots) != set(members):
            refuse("evaluator_trial_invalid", field="candidateRoots")
        roots = {}
        for member, value in candidate_roots.items():
            path = Path(os.fspath(value))
            if not path.is_absolute() or not path.is_dir():
                refuse("evaluator_trial_invalid", field="candidateRoots", member=member)
            roots[member] = str(path.resolve(strict=True))
        cutoff_at = _illegal_time(cutoff_at, "evaluator_trial_invalid")

        existing = self.root / "trial.json"
        if existing.exists():
            record = _read_json(existing)
            fresh = candidate.manifest_of(candidate.tree_files(str(baseline_root)))
            same = (record["trialId"] == trial_id and record["runId"] == run_id
                    and record["members"] == sorted(members)
                    and record["cutoffAt"] == cutoff_at
                    and record["baselineHash"] == candidate.manifest_hash(fresh)
                    and record["baselineManifest"] == fresh
                    and record["candidateRoots"] == dict(sorted(roots.items()))
                    and record["configHash"] == self.config_hash
                    and record["adapter"] == self.adapter.describe())
            if not same:
                refuse("evaluator_trial_conflict", trialId=trial_id,
                       reason="second_registration_differs")
            self._baseline_cache = None
            result = {"ok": True, "replayed": True, "bound": False,
                      "trial": self.trial_public(record)}
            if run_id is not None:
                binding = self._bind(record, run_id, members, source="register_trial")
                result["bound"] = not binding["replayed"]
                result["runs"] = binding["runs"]
            return result

        baseline = self._pin_baseline(baseline_root)
        record = {
            "schemaVersion": PROTOCOL_VERSION,
            "trialId": trial_id,
            # The Run named at registration, kept for the single-Run contract; `bindings.json` is
            # what membership is actually checked against.
            "runId": run_id,
            "members": sorted(members),
            "cutoffAt": cutoff_at,
            "registeredAt": self._now(),
            "baselineManifest": baseline["manifest"],
            "baselineHash": baseline["hash"],
            "candidateRoots": dict(sorted(roots.items())),
            "adapter": self.adapter.describe(),
            "configHash": self.config_hash,
        }
        self.adapter.edit_surface(baseline["manifest"])
        _write_once(self.root / "trial.json", record)
        self._baseline_cache = None
        result = {"ok": True, "replayed": False, "bound": False,
                  "trial": self.trial_public(record)}
        if run_id is not None:
            binding = self._bind(record, run_id, members, source="register_trial")
            result["bound"] = True
            result["runs"] = binding["runs"]
        self._event("trial_registered", trialId=trial_id, runId=run_id,
                    baselineHash=baseline["hash"], cutoffAt=cutoff_at)
        return result

    def bind_run(self, *, trial_id, run_id, members):
        """Record that one Run owns part of the registered roster; idempotent, append-only.

        Board OFF is one Run per peer, so the trial's Runs appear one at a time. A Run may only be
        bound once, and a member belongs to exactly one Run in a trial: rebinding either side is
        `evaluator_trial_conflict` instead of silently moving a submission's attribution.
        """
        trial = self._trial()
        _identifier(trial_id, "evaluator_trial_unknown", "trialId")
        if trial_id != trial["trialId"]:
            refuse("evaluator_trial_unknown", trialId=trial_id)
        return self._bind(trial, run_id, members, source="bind_run")

    def _bind(self, trial, run_id, members, *, source):
        run_id = _identifier(run_id, "evaluator_trial_invalid", "runId")
        if not isinstance(members, list) or not members:
            refuse("evaluator_trial_invalid", field="members")
        members = [_identifier(member, "evaluator_trial_invalid", "memberId")
                   for member in members]
        if len(set(members)) != len(members):
            refuse("evaluator_trial_invalid", reason="duplicate_member")
        unknown = sorted(set(members) - set(trial["members"]))
        if unknown:
            refuse("evaluator_trial_invalid", field="members",
                   reason="member_not_registered", members=unknown)
        current = self._bindings(trial)["runs"]
        recorded = current.get(run_id)
        target = self.root / "bindings.json"
        if recorded is not None:
            if recorded != sorted(members):
                refuse("evaluator_trial_conflict", runId=run_id, reason="run_rebound")
            if target.exists():
                return {"ok": True, "replayed": True, "runId": run_id, "members": recorded,
                        "runs": current}
            # The implicit single-Run binding of a store written before `bindings.json`: write it
            # down so a second Run can be bound beside it.
            return {"ok": True, "replayed": True, "runId": run_id, "members": recorded,
                    "runs": self._write_bindings(trial, current, trace=False)}
        owner = {member: run for run, bound in current.items() for member in bound}
        for member in members:
            if member in owner:
                refuse("evaluator_trial_conflict", memberId=member,
                       reason="member_already_bound", runId=owner[member])
        current[run_id] = sorted(members)
        runs = self._write_bindings(trial, current, trace=True, run_id=run_id, source=source)
        return {"ok": True, "replayed": False, "runId": run_id, "members": sorted(members),
                "runs": runs}

    def _write_bindings(self, trial, runs, *, trace, run_id=None, source=None):
        """Persist the Run -> members map; one writer, sorted, atomically replaced."""
        record = {"schemaVersion": PROTOCOL_VERSION, "trialId": trial["trialId"],
                  "runs": dict(sorted(runs.items())), "updatedAt": self._now()}
        replace_json(self.root / "bindings.json", record)
        if trace:
            self._event("run_bound", runId=run_id, members=record["runs"][run_id],
                        source=source)
        return record["runs"]

    def _bindings(self, trial):
        """The trial's Run -> members map.

        A store written before `bindings.json` existed has exactly the single Run named at
        registration, so it reads with that implicit binding instead of needing a migration.
        """
        target = self.root / "bindings.json"
        if target.exists():
            record = _read_json(target)
            runs = record.get("runs")
            if record.get("trialId") != trial["trialId"] or not isinstance(runs, dict):
                refuse("evaluator_store_corrupt", reason="bindings_invalid")
            return {"runs": {run: list(members) for run, members in runs.items()}}
        if trial.get("runId"):
            return {"runs": {trial["runId"]: list(trial["members"])}}
        return {"runs": {}}

    def _pin_baseline(self, baseline_root):
        captures = candidate.tree_files(str(baseline_root))
        manifest = candidate.manifest_of(captures)
        manifest_hash = candidate.manifest_hash(manifest)
        directory = self.root / "baseline"
        # A fresh registration may follow an interrupted one; the pinned baseline is re-derived
        # from the same reviewed root rather than merged with a partial copy.
        shutil.rmtree(directory, ignore_errors=True)
        if (self.root / "baseline.json").exists():
            (self.root / "baseline.json").unlink()
        self._materialize(directory, {item["path"]: item["raw"] for item in captures})
        stored = self._read_manifest_tree(directory, manifest)
        _write_once(self.root / "baseline.json", manifest)
        self._baseline_cache = stored
        return {"manifest": manifest, "hash": manifest_hash}

    def trial_public(self, record):
        runs = self._bindings(record)["runs"]
        return {"schemaVersion": PROTOCOL_VERSION, "trialId": record["trialId"],
                # `runId` is the single-Run spelling (`null` for a trial registered before its
                # Runs exist); `runs` is the binding the membership check actually uses.
                "runId": record.get("runId"), "runs": runs,
                "members": list(record["members"]),
                "cutoffAt": record["cutoffAt"], "baselineHash": record["baselineHash"],
                "adapter": record["adapter"], "configHash": record["configHash"],
                "registeredAt": record["registeredAt"]}

    def _trial(self):
        target = self.root / "trial.json"
        if not target.exists():
            refuse("evaluator_trial_unknown", reason="trial_not_registered")
        return _read_json(target)

    # -- filesystem helpers ---------------------------------------------------------------

    @staticmethod
    def _materialize(directory, mapping):
        for path, raw in sorted(mapping.items()):
            target = Path(directory) / path
            target.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
            write_new(target, raw)

    @staticmethod
    def _read_manifest_tree(directory, manifest):
        if not manifest:
            refuse("evaluator_store_corrupt", reason="empty_manifest")
        values = {}
        for entry in manifest:
            target = Path(directory) / entry["path"]
            try:
                fd = os.open(target, os.O_RDONLY | os.O_NOFOLLOW)
            except OSError as error:
                refuse("evaluator_store_corrupt", path=entry["path"], errno=error.errno)
            try:
                info = os.fstat(fd)
                if not stat.S_ISREG(info.st_mode):
                    refuse("evaluator_store_corrupt", path=entry["path"], reason="not_regular")
                chunks, remaining = [], info.st_size
                while remaining:
                    chunk = os.read(fd, min(remaining, 1 << 20))
                    if not chunk:
                        break
                    chunks.append(chunk)
                    remaining -= len(chunk)
                raw = b"".join(chunks)
            finally:
                os.close(fd)
            if len(raw) != entry["size"] or digest(raw) != entry["sha256"]:
                refuse("evaluator_store_corrupt", path=entry["path"], reason="digest_mismatch")
            values[entry["path"]] = raw
        return values

    def _baseline(self):
        if self._baseline_cache is None:
            record = self._trial()
            self._baseline_cache = self._read_manifest_tree(self.root / "baseline",
                                                           record["baselineManifest"])
        return self._baseline_cache

    def _append(self, target, value):
        raw = canonical(value) + b"\n"
        fd = os.open(target, os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        try:
            view = memoryview(raw)
            while view:
                view = view[os.write(fd, view):]
            os.fsync(fd)
        finally:
            os.close(fd)
        fsync_dir(Path(target).parent)

    def _event(self, kind, **fields):
        row = {"at": self._now(), "event": kind} | fields
        self._append(self.root / "events.jsonl", row)

    # -- membership / cutoff --------------------------------------------------------------

    def _member(self, trial, run_id, member_id):
        bound = self._bindings(trial)["runs"].get(run_id, ())
        if member_id not in trial["members"] or member_id not in bound:
            # Deliberately identical for "wrong run", "unknown member", "another group's member"
            # and "this member belongs to a different Run": existence of a member or submission is
            # not disclosed.
            refuse("evaluator_member_mismatch", reason="not_a_member_of_this_run")
        return member_id

    def _member_run(self, trial, member_id):
        """The Run that owns this member; a member of a trial belongs to exactly one Run.

        A controller-side cutoff names the member, not the Run, so it must resolve the binding
        instead of assuming the trial's registration-time Run.
        """
        for run_id, members in self._bindings(trial)["runs"].items():
            if member_id in members:
                return run_id
        refuse("evaluator_member_mismatch", reason="not_a_member_of_this_run")

    def _cutoffs(self):
        target = self.root / "cutoff.json"
        return _read_json(target) if target.exists() else {"trial": None, "members": {}}

    def _cutoff_for(self, trial, member_id):
        record = self._cutoffs()
        candidates = [trial["cutoffAt"]]
        if record["trial"]:
            candidates.append(record["trial"]["cutoffAt"])
        if member_id and member_id in record["members"]:
            candidates.append(record["members"][member_id]["cutoffAt"])
        return min(candidates)

    def cutoff(self, *, trial_id, reason, member_id=None):
        trial = self._trial()
        _identifier(trial_id, "evaluator_trial_unknown", "trialId")
        if trial_id != trial["trialId"]:
            refuse("evaluator_trial_unknown", trialId=trial_id)
        if not isinstance(reason, str) or not reason.strip() or len(reason) > 200:
            refuse("evaluator_request_invalid", field="reason")
        if member_id is not None:
            self._member_run(trial, member_id)
        record = self._cutoffs()
        if member_id is None:
            if record["trial"]:
                return {"ok": True, "replayed": True, "scope": "trial",
                        "cutoff": record["trial"]}
            entry = {"cutoffAt": self._now(), "reason": reason.strip(),
                     "recordedAt": self._now()}
            record["trial"] = entry
            scope = "trial"
        else:
            if member_id in record["members"]:
                return {"ok": True, "replayed": True, "scope": "member",
                        "memberId": member_id, "cutoff": record["members"][member_id]}
            entry = {"cutoffAt": self._now(), "reason": reason.strip(),
                     "recordedAt": self._now()}
            record["members"][member_id] = entry
            scope = "member"
        replace_json(self.root / "cutoff.json", record)
        self._event("cutoff_recorded", scope=scope, memberId=member_id,
                    cutoffAt=entry["cutoffAt"], reason=entry["reason"])
        return {"ok": True, "replayed": False, "scope": scope, "memberId": member_id,
                "cutoff": entry}

    # -- submissions ----------------------------------------------------------------------

    def submit(self, request):
        trial = self._trial()
        if not isinstance(request, dict):
            refuse("evaluator_request_invalid", reason="object_required")
        unknown = sorted(set(request) - set(_REQUEST_FIELDS))
        if unknown:
            refuse("evaluator_request_invalid", fields=unknown)
        required = ("schemaVersion", "trialId", "runId", "memberId", "requestId", "files")
        missing = sorted(set(required) - set(request))
        if missing:
            refuse("evaluator_request_invalid", missing=missing)
        if request["schemaVersion"] != PROTOCOL_VERSION:
            refuse("evaluator_schema_unsupported", schemaVersion=request["schemaVersion"],
                   supported=PROTOCOL_VERSION)
        trial_id = _identifier(request["trialId"], "evaluator_trial_unknown", "trialId")
        if trial_id != trial["trialId"]:
            refuse("evaluator_trial_unknown", trialId=trial_id)
        if self.config_hash != trial["configHash"]:
            # The admission check uses this client's adapter edit surface, so a client built from a
            # different config would admit bytes the trial's own rule does not allow.
            refuse("evaluator_config_mismatch", computed=self.config_hash,
                   registered=trial["configHash"])
        run_id = _identifier(request["runId"], "evaluator_member_mismatch", "runId")
        member = _identifier(request["memberId"], "evaluator_member_mismatch", "memberId")
        self._member(trial, run_id, member)
        request_id = _identifier(request["requestId"], "evaluator_request_invalid", "requestId")

        # A retry of an already-accepted request replays even after cutoff: the board contract is
        # "same request/hash returns the same submission", and a replay admits no new work.
        previous = self._request_record(member, request_id)
        if previous is not None:
            return self._replay_request(trial, previous, request)

        cutoff_at = self._cutoff_for(trial, member)
        if self._now() >= cutoff_at:
            refuse("evaluator_cutoff_reached", cutoffAt=cutoff_at, memberId=member)

        claims = request.get("claimed")
        if claims is not None:
            if not isinstance(claims, dict) or len(canonical(claims)) > _MAX_CLAIM_BYTES:
                refuse("evaluator_request_invalid", field="claimed")
        capture_root = trial["candidateRoots"][member]
        captures = candidate.capture_files(capture_root, request["files"])
        manifest = candidate.manifest_of(captures)
        manifest_hash = candidate.manifest_hash(manifest)
        if request.get("candidateSha256") not in (None, manifest_hash):
            refuse("evaluator_candidate_hash_mismatch",
                   declared=request["candidateSha256"], computed=manifest_hash)
        baseline = self._baseline()
        submitted = {item["path"]: item["raw"] for item in captures}
        # A submission is a delta over the pinned baseline: only the named paths are replaced.
        # Verify the same reconstructed tree `_evaluate` runs (baseline | submitted), so a
        # multi-file baseline does not force a Worker to resubmit every unchanged file. A delta
        # submission cannot express file removal; `deletableFiles` is not reachable through
        # `submit` until the request carries a removal field.
        report = candidate.verify_edit_surface(
            baseline, dict(baseline) | submitted,
            self.adapter.edit_surface(trial["baselineManifest"]))

        # Bound the admission before the immutable copy; enqueue only after the bytes and the
        # admission record are durable, so a queued submission always has stored bytes to run.
        submission_id = "sub-" + secrets.token_hex(12)
        self._admission_check(member)
        accepted_at = self._now()
        directory = self.root / "submissions" / submission_id
        try:
            self._materialize(directory / "files", {item["path"]: item["raw"]
                                                    for item in captures})
            stored = self._read_manifest_tree(directory / "files", manifest)
            if any(stored[item["path"]] != item["raw"] for item in captures):
                refuse("evaluator_candidate_raced", path="store", reason="store_readback")
            record = {
                "schemaVersion": PROTOCOL_VERSION,
                "submissionId": submission_id,
                "trialId": trial["trialId"],
                "runId": run_id,
                "memberId": member,
                "requestId": request_id,
                "acceptedAt": accepted_at,
                "state": "queued",
                "manifest": manifest,
                "candidateSha256": manifest_hash,
                "editReport": report,
                "adapter": self.adapter.describe(),
                "configHash": self.config_hash,
                # Worker-reported metadata is kept for audit only. It is never scored, and the
                # evaluator never adopts a Worker's own valid/invalid or score label.
                "claimed": {"trusted": False, "value": claims} if claims else None,
            }
            _write_once(directory / "submission.json", record)
            request_path = self._request_record_path(member, request_id)
            request_path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
            self.queue.push(member, submission_id)
            created = _write_once(request_path,
                                  {"requestId": request_id, "memberId": member, "runId": run_id,
                                   "trialId": trial["trialId"], "submissionId": submission_id,
                                   "candidateSha256": manifest_hash, "acceptedAt": accepted_at})
            if not created:
                # Lost a concurrent admission race for the same (member, requestId). Keep the first
                # durable record, release this attempt's queue slot and stored copy, then replay it.
                self.queue.discard(member, submission_id)
                shutil.rmtree(directory, ignore_errors=True)
                existing = self._request_record(member, request_id)
                if existing is None:
                    refuse("evaluator_submission_conflict", requestId=request_id,
                           reason="request_record_race")
                return self._replay_request(trial, existing, request)
        except Exception:
            self.queue.discard(member, submission_id)
            shutil.rmtree(directory, ignore_errors=True)
            raise
        self._event("accepted", submissionId=submission_id, memberId=member,
                    candidateSha256=manifest_hash, requestId=request_id)
        return {"ok": True, "replayed": False, "schemaVersion": PROTOCOL_VERSION,
                "submissionId": submission_id, "requestId": request_id, "memberId": member,
                "state": "queued", "acceptedAt": accepted_at,
                "candidateSha256": manifest_hash, "manifest": manifest,
                "editReport": report, "claimed": {"trusted": False, "scored": False}}

    def _request_record_path(self, member, request_id):
        return self.root / "requests" / member / f"{request_id}.json"

    def _request_record(self, member, request_id):
        target = self._request_record_path(member, request_id)
        return _read_json(target) if target.exists() else None

    def _replay_request(self, trial, previous, request):
        submission = self._submission(previous["submissionId"])
        if (submission["candidateSha256"] != previous["candidateSha256"]
                or submission["memberId"] != previous["memberId"]):
            refuse("evaluator_submission_conflict", requestId=previous["requestId"])
        self._member(trial, submission["runId"], submission["memberId"])
        # Same request identity must name the same bytes. The declared digest is authoritative
        # when present; otherwise the current candidate root is re-read, because a worker that
        # changed the file after admission is submitting a different candidate under an old id.
        current = request.get("candidateSha256")
        verified = current is not None
        if current is None:
            try:
                captures = candidate.capture_files(
                    trial["candidateRoots"][submission["memberId"]], request["files"])
                current = candidate.manifest_hash(candidate.manifest_of(captures))
                verified = True
            except Refusal:
                current = None
        if current is not None and current != submission["candidateSha256"]:
            refuse("evaluator_submission_conflict", requestId=previous["requestId"],
                   reason="bytes_changed")
        return {"ok": True, "replayed": True, "schemaVersion": PROTOCOL_VERSION,
                "submissionId": submission["submissionId"],
                "requestId": submission["requestId"], "memberId": submission["memberId"],
                "state": submission["state"], "acceptedAt": submission["acceptedAt"],
                "candidateSha256": submission["candidateSha256"],
                "contentVerified": verified,
                "manifest": submission["manifest"],
                "editReport": submission["editReport"],
                "claimed": {"trusted": False, "scored": False}}

    def _submission(self, submission_id):
        if not isinstance(submission_id, str) or not _SUBMISSION.match(submission_id):
            refuse("evaluator_submission_unknown", reason="invalid_id")
        target = self.root / "submissions" / submission_id / "submission.json"
        if not target.exists():
            refuse("evaluator_submission_unknown", submissionId=submission_id)
        return _read_json(target)

    def _submissions(self):
        directory = self.root / "submissions"
        if not directory.exists():
            return []
        rows = []
        for child in sorted(directory.iterdir()):
            target = child / "submission.json"
            if _SUBMISSION.match(child.name) and target.exists():
                rows.append(_read_json(target))
        return rows

    def _admission_check(self, member):
        """Refuse an admission over the queue bounds using the **stored** submission states.

        The Worker entry runs as a fresh process per submission (`peer_evaluator.py`), so the
        in-process `FairQueue` is always empty there and a bound that read only it would never
        refuse. The durable states are what every process shares: `queued` + `running` is the
        member's outstanding work, and `queued` across the trial is the queue depth. This is the
        same rule `FairQueue.check` states, read from evidence instead of memory.
        """
        records = self._submissions()
        outstanding = sum(1 for record in records
                          if record.get("memberId") == member
                          and record.get("state") in ("queued", "running"))
        depth = sum(1 for record in records if record.get("state") == "queued")
        if outstanding >= self.queue.max_outstanding_per_member:
            refuse("evaluator_member_limit", member=member,
                   limit=self.queue.max_outstanding_per_member, outstanding=outstanding)
        if depth >= self.queue.max_queue_depth:
            refuse("evaluator_queue_full", limit=self.queue.max_queue_depth, depth=depth)

    def _result(self, submission_id):
        target = self.root / "submissions" / submission_id / "result.json"
        return _read_json(target) if target.exists() else None

    def _set_state(self, submission_id, **fields):
        target = self.root / "submissions" / submission_id / "submission.json"
        record = _read_json(target)
        record.update(fields)
        replace_json(target, record)
        return record

    def _submission_for(self, trial, run_id, member, submission_id):
        self._member(trial, run_id, member)
        record = self._submission(submission_id)
        if (record["trialId"] != trial["trialId"] or record["runId"] != run_id
                or record["memberId"] != member):
            # A known id that belongs to another member/run/trial is a member mismatch; a
            # non-existent id is already `evaluator_submission_unknown` from `_submission`.
            refuse("evaluator_member_mismatch", reason="submission_not_visible_to_member")
        return record

    # -- status and public result ---------------------------------------------------------

    def status(self, *, trial_id, run_id, member_id):
        trial = self._trial()
        _identifier(trial_id, "evaluator_trial_unknown", "trialId")
        if trial_id != trial["trialId"]:
            refuse("evaluator_trial_unknown", trialId=trial_id)
        self._member(trial, run_id, member_id)
        cutoff_at = self._cutoff_for(trial, member_id)
        rows = [record for record in self._submissions()
                if record["memberId"] == member_id and record["trialId"] == trial_id]
        queue = self.queue.snapshot()["members"].get(member_id, {})
        submissions = []
        for record in rows:
            result = self._result(record["submissionId"])
            row = {"submissionId": record["submissionId"],
                   "requestId": record["requestId"], "state": record["state"],
                   "acceptedAt": record["acceptedAt"]}
            if result is not None:
                row.update({"outcome": result["outcome"], "score": result["score"],
                            "reason": self._public_reason(result),
                            "finishedAt": result["finishedAt"],
                            "eligible": self._eligible(result, cutoff_at)})
            submissions.append(row)
        return {"ok": True, "schemaVersion": PROTOCOL_VERSION, "trialId": trial_id,
                "runId": run_id, "memberId": member_id, "cutoffAt": cutoff_at,
                "cutoffReached": self._now() >= cutoff_at,
                "queue": {"memberQueued": queue.get("queued", 0),
                          "memberRunning": queue.get("running", 0),
                          "queueBounds": {"maxOutstandingPerMember":
                                          self.queue.max_outstanding_per_member,
                                          "maxQueueDepth": self.queue.max_queue_depth}},
                "submissions": submissions}

    @staticmethod
    def _eligible(result, cutoff_at):
        if result["outcome"] != "valid":
            return False
        return result["acceptedAt"] <= cutoff_at and result["finishedAt"] <= cutoff_at

    @staticmethod
    def _public_reason(result):
        return public_reason(result)

    def result(self, *, trial_id, run_id, member_id, submission_id):
        trial = self._trial()
        _identifier(trial_id, "evaluator_trial_unknown", "trialId")
        if trial_id != trial["trialId"]:
            refuse("evaluator_trial_unknown", trialId=trial_id)
        record = self._submission_for(trial, run_id, member_id, submission_id)
        result = self._result(submission_id)
        if result is None:
            refuse("evaluator_result_pending", submissionId=submission_id,
                   state=record["state"])
        cutoff_at = self._cutoff_for(trial, member_id)
        return {"ok": True, "schemaVersion": PROTOCOL_VERSION,
                "submissionId": submission_id, "state": "finished",
                "outcome": result["outcome"], "score": result["score"],
                "metric": result["metric"], "reason": self._public_reason(result),
                "acceptedAt": result["acceptedAt"], "finishedAt": result["finishedAt"],
                "candidateSha256": result["candidateSha256"],
                "eligible": self._eligible(result, cutoff_at)}

    # -- evaluation -----------------------------------------------------------------------

    def drain(self, *, max_items=None, reason="drain"):
        """Evaluate queued submissions; late results are recorded and stay ineligible."""
        processed = []
        while max_items is None or len(processed) < max_items:
            token = self.queue.pop()
            if token is None:
                break
            processed.append(self._evaluate(token))
        if processed:
            self._event("drained", count=len(processed), reason=reason)
        return {"ok": True, "processed": processed, "queue": self.queue.snapshot()}

    def _evaluate(self, submission_id):
        record = self._submission(submission_id)
        member = record["memberId"]
        started_at = self._now()
        self._set_state(submission_id, state="running", startedAt=started_at)
        self._event("started", submissionId=submission_id, memberId=member)
        sandbox = self.root / "runs" / submission_id
        process, verdict = None, None
        try:
            if sandbox.exists():
                shutil.rmtree(sandbox)
            for name in ("repo", "output", "home", "temp"):
                (sandbox / name).mkdir(parents=True, mode=0o700)
            baseline = self._baseline()
            submitted = self._read_manifest_tree(
                self.root / "submissions" / submission_id / "files", record["manifest"])
            merged = dict(baseline) | submitted
            # Re-check the edit surface from the stored bytes: admission already refused an
            # out-of-surface candidate, and this makes it impossible for a stored submission
            # admitted under a different (or edited) client config to be scored.
            candidate.verify_edit_surface(
                baseline, merged, self.adapter.edit_surface(self._trial()["baselineManifest"]))
            self._materialize(sandbox / "repo", merged)
            rebuilt = candidate.tree_files(str(sandbox / "repo"))
            expected = candidate.manifest_hash(
                [{"path": path, "sha256": digest(raw), "size": len(raw)}
                 for path, raw in sorted(merged.items())])
            if candidate.manifest_hash(candidate.manifest_of(rebuilt)) != expected:
                refuse("evaluator_candidate_bytes_changed", submissionId=submission_id)
            environment = runner.sanitize_environment(
                os.environ, home=sandbox / "home", temp=sandbox / "temp",
                threads=self.config["limits"]["threads"], extra=self.adapter.environment())
            argv = self.adapter.command(repo=sandbox / "repo", output=sandbox / "output",
                                        home=sandbox / "home", temp=sandbox / "temp")
            try:
                process = runner.run(argv, cwd=sandbox / "repo", env=environment,
                                     limits=self.config["limits"],
                                     affinity=self.config["cpuAffinity"])
            except (OSError, subprocess.SubprocessError) as error:
                process = {"refused": "harness_start_failed",
                           "error": type(error).__name__}
                verdict = {"outcome": "error",
                           "reason": "evaluator_harness_start_failed", "score": None}
            if verdict is None:
                try:
                    verdict = self.adapter.classify(process=process,
                                                    output_dir=sandbox / "output")
                except Refusal as refusal:
                    verdict = {"outcome": "error", "reason": refusal.code, "score": None}
        except Refusal as refusal:
            process = {"refused": refusal.code, "details": refusal.details}
            verdict = {"outcome": "error", "reason": refusal.code, "score": None}
        except OSError as error:
            process = {"refused": "sandbox_failed", "error": type(error).__name__}
            verdict = {"outcome": "error", "reason": "evaluator_sandbox_failed",
                       "score": None}
        finished_at = self._now()
        result = {
            "schemaVersion": PROTOCOL_VERSION,
            "submissionId": submission_id,
            "trialId": record["trialId"],
            "runId": record["runId"],
            "memberId": member,
            "requestId": record["requestId"],
            "outcome": verdict["outcome"],
            "score": verdict.get("score"),
            "reason": verdict.get("reason"),
            "metric": self.adapter.metric,
            "acceptedAt": record["acceptedAt"],
            "startedAt": started_at,
            "finishedAt": finished_at,
            "candidateSha256": record["candidateSha256"],
            "adapter": self.adapter.describe(),
            "configHash": self.config_hash,
            "isolation": runner.isolation_declaration(self.config["isolation"]["tier"]),
            "process": process,
        }
        _write_once(self.root / "submissions" / submission_id / "result.json", result)
        self._set_state(submission_id, state="finished", outcome=result["outcome"],
                        score=result["score"], finishedAt=finished_at)
        self.queue.complete(member, submission_id)
        self._event("finished", submissionId=submission_id, memberId=member,
                    outcome=result["outcome"], score=result["score"], reason=result["reason"])
        return result

    def recover(self):
        """Re-enqueue admits that were queued when the process stopped; never re-run a start.

        A submission recorded as `running` has no verifiable child process after a restart, so it
        becomes `unknown` evidence — not a retry, and not a zero.
        """
        requeued, unknown, already = [], [], []
        for record in self._submissions():
            submission_id, member = record["submissionId"], record["memberId"]
            if record["state"] == "finished":
                continue
            if record["state"] == "running":
                existing = self._result(submission_id)
                if existing is not None:
                    # Crash window: the result was durable but the state marker was not updated.
                    # Adopt the recorded outcome instead of overwriting it with `unknown`.
                    self._set_state(submission_id, state="finished",
                                    outcome=existing["outcome"], score=existing["score"],
                                    finishedAt=existing["finishedAt"])
                    continue
                result = {
                    "schemaVersion": PROTOCOL_VERSION, "submissionId": submission_id,
                    "trialId": record["trialId"], "runId": record["runId"],
                    "memberId": member, "requestId": record["requestId"],
                    "outcome": "unknown", "score": None,
                    "reason": "evaluator_restarted", "metric": self.adapter.metric,
                    "acceptedAt": record["acceptedAt"],
                    "startedAt": record.get("startedAt"),
                    "finishedAt": self._now(),
                    "candidateSha256": record["candidateSha256"],
                    "adapter": self.adapter.describe(),
                    "configHash": self.config_hash,
                    "isolation": runner.isolation_declaration(
                        self.config["isolation"]["tier"]),
                    "process": {"refused": "evaluator_restarted"},
                }
                _write_once(self.root / "submissions" / submission_id / "result.json", result)
                self._set_state(submission_id, state="finished", outcome="unknown",
                                score=None, finishedAt=result["finishedAt"])
                unknown.append(submission_id)
                continue
            try:
                self.queue.push(member, submission_id)
            except Refusal:
                already.append(submission_id)
                continue
            requeued.append(submission_id)
        return {"ok": True, "requeued": requeued, "unknown": unknown,
                "already": already, "queue": self.queue.snapshot()}

    # -- selection ------------------------------------------------------------------------

    def select(self, *, trial_id):
        trial = self._trial()
        _identifier(trial_id, "evaluator_trial_unknown", "trialId")
        if trial_id != trial["trialId"]:
            refuse("evaluator_trial_unknown", trialId=trial_id)
        direction = self.config["score"]["direction"]
        eligible, ineligible = [], []
        for record in self._submissions():
            if record["trialId"] != trial_id:
                continue
            result = self._result(record["submissionId"])
            if result is None:
                ineligible.append({"submissionId": record["submissionId"],
                                   "reason": "not_finished"})
                continue
            cutoff_at = self._cutoff_for(trial, record["memberId"])
            if result["outcome"] != "valid":
                ineligible.append({"submissionId": result["submissionId"],
                                   "reason": result["outcome"]})
            elif result["acceptedAt"] > cutoff_at:
                ineligible.append({"submissionId": result["submissionId"],
                                   "reason": "submitted_after_cutoff"})
            elif result["finishedAt"] > cutoff_at:
                ineligible.append({"submissionId": result["submissionId"],
                                   "reason": "finished_after_cutoff"})
            else:
                eligible.append(result)
        if direction == "minimize":
            ordered = sorted(eligible, key=lambda row: (row["score"],
                                                        row["acceptedAt"],
                                                        row["candidateSha256"]))
        else:
            ordered = sorted(eligible, key=lambda row: (-row["score"],
                                                        row["acceptedAt"],
                                                        row["candidateSha256"]))
        best = ordered[0] if ordered else None
        selection = {
            "schemaVersion": PROTOCOL_VERSION,
            "trialId": trial_id,
            "rule": {"direction": direction,
                     "tieBreak": list(self.config["score"]["tieBreak"]),
                     "registeredCutoffAt": trial["cutoffAt"],
                     "effectiveCutoffAt": self._cutoff_for(trial, None),
                     "validOnly": True, "lateResultsEligible": False},
            "eligible": [{"submissionId": row["submissionId"], "memberId": row["memberId"],
                          "score": row["score"], "acceptedAt": row["acceptedAt"],
                          "finishedAt": row["finishedAt"],
                          "candidateSha256": row["candidateSha256"]} for row in ordered],
            "ineligible": ineligible,
            "candidate": None if best is None else {
                "submissionId": best["submissionId"], "memberId": best["memberId"],
                "score": best["score"], "metric": best["metric"],
                "acceptedAt": best["acceptedAt"], "finishedAt": best["finishedAt"],
                "candidateSha256": best["candidateSha256"]},
            "decidedAt": self._now(),
        }
        return {"ok": True, **selection}

    def freeze_selection(self, *, trial_id):
        trial = self._trial()
        if trial_id != trial["trialId"]:
            refuse("evaluator_trial_unknown", trialId=trial_id)
        selection = self.select(trial_id=trial_id)
        selection.pop("ok", None)
        target = self.root / "selection.json"
        if target.exists():
            frozen = _read_json(target)
            current = frozen.get("candidate")
            decided = selection.get("candidate")
            if (current or {}).get("submissionId") != (decided or {}).get("submissionId"):
                refuse("evaluator_selection_frozen",
                       frozenCandidate=(current or {}).get("submissionId"),
                       currentCandidate=(decided or {}).get("submissionId"))
            return {"ok": True, "replayed": True, "selection": frozen}
        frozen = dict(selection, frozen=True, frozenAt=self._now())
        frozen["selectionHash"] = digest(canonical(frozen))
        _write_once(target, frozen)
        self._event("selection_frozen", trialId=trial_id,
                    submissionId=(selection["candidate"] or {}).get("submissionId"),
                    selectionHash=frozen["selectionHash"])
        return {"ok": True, "replayed": False, "selection": frozen}

    def record_hidden(self, *, trial_id, scores):
        """Record hidden scores without letting them re-select the frozen candidate."""
        trial = self._trial()
        if trial_id != trial["trialId"]:
            refuse("evaluator_trial_unknown", trialId=trial_id)
        target = self.root / "selection.json"
        if not target.exists():
            refuse("evaluator_selection_required",
                   reason="freeze_selection_before_hidden_scoring")
        frozen = _read_json(target)
        if not isinstance(scores, dict) or not scores:
            refuse("evaluator_hidden_invalid", reason="scores_required")
        known = {record["submissionId"]: record for record in self._submissions()}
        normalized = {}
        for submission_id, score in scores.items():
            if submission_id not in known:
                refuse("evaluator_hidden_invalid", submissionId=submission_id,
                       reason="unknown_submission")
            value = runner.finite_score(score)
            if value is None:
                refuse("evaluator_hidden_invalid", submissionId=submission_id,
                       reason="score_not_finite")
            normalized[submission_id] = value
        existing = self.root / "hidden.json"
        if existing.exists():
            previous = _read_json(existing)
            if previous["scores"] != normalized:
                refuse("evaluator_hidden_conflict", reason="hidden_scores_already_recorded")
            return {"ok": True, "replayed": True,
                    "primarySubmissionId": previous["primarySubmissionId"],
                    "scores": previous["scores"],
                    "recordedAt": previous["recordedAt"],
                    "selectionHash": previous["selectionHash"],
                    "selectionChanged": False,
                    "hiddenRanking": previous["hiddenRanking"]}
        direction = self.config["score"]["direction"]
        ranked = sorted(normalized.items(), key=lambda row: (
            row[1] if direction == "minimize" else -row[1], row[0]))
        record = {
            "schemaVersion": PROTOCOL_VERSION,
            "trialId": trial_id,
            "primarySubmissionId": (frozen["candidate"] or {}).get("submissionId"),
            "selectionHash": frozen["selectionHash"],
            "selectionChanged": False,
            "scores": normalized,
            "hiddenRanking": [submission_id for submission_id, _ in ranked],
            "recordedAt": self._now(),
        }
        _write_once(existing, record)
        self._event("hidden_recorded", trialId=trial_id,
                    primarySubmissionId=record["primarySubmissionId"])
        return {"ok": True, "replayed": False,
                "primarySubmissionId": record["primarySubmissionId"],
                "scores": record["scores"], "recordedAt": record["recordedAt"],
                "selectionHash": record["selectionHash"],
                "selectionChanged": False,
                "hiddenRanking": record["hiddenRanking"]}

    # -- archive / control-plane material -------------------------------------------------

    def archive_summary(self, *, trial_id):
        """Controller-facing evidence bundle for `trial-summary.json`; no Worker calls this."""
        trial = self._trial()
        if trial_id != trial["trialId"]:
            refuse("evaluator_trial_unknown", trialId=trial_id)
        rows = []
        for record in self._submissions():
            result = self._result(record["submissionId"])
            cutoff_at = self._cutoff_for(trial, record["memberId"])
            row = {"submissionId": record["submissionId"], "memberId": record["memberId"],
                   "requestId": record["requestId"], "state": record["state"],
                   "acceptedAt": record["acceptedAt"],
                   "candidateSha256": record["candidateSha256"],
                   "manifest": record["manifest"], "editReport": record["editReport"],
                   "claimed": record["claimed"]}
            if result is None:
                row["eligible"] = False
            else:
                row.update({"outcome": result["outcome"], "score": result["score"],
                            "reason": result["reason"],
                            "finishedAt": result["finishedAt"],
                            "eligible": self._eligible(result, cutoff_at),
                            "late": (result["finishedAt"] > cutoff_at
                                     or result["acceptedAt"] > cutoff_at)})
            rows.append(row)
        selection = self.root / "selection.json"
        hidden = self.root / "hidden.json"
        return {"schemaVersion": PROTOCOL_VERSION, "trial": self.trial_public(trial),
                "runs": self._bindings(trial)["runs"],
                "rule": self.select(trial_id=trial_id)["rule"],
                "submissions": rows,
                "selection": _read_json(selection) if selection.exists() else None,
                "hidden": _read_json(hidden) if hidden.exists() else None,
                "configHash": self.config_hash,
                "isolation": runner.isolation_declaration(self.config["isolation"]["tier"]),
                "cutoff": self._cutoffs(),
                "queue": self.queue.snapshot()}

