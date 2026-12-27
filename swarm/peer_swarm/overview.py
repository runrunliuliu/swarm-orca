"""Live observation projections for the full Overview (D7 / M5, design §3.5C).

Two files, both written by the scheduler inside the trial state directory and read back by
`orchestration.peerStatus`:

* `members.v1.json` — one row per planned member: the Run and dispatch its controller reported, the
  worktree, a bounded diff summary and the usage *coverage* the capture recorded;
* `evaluation.v1.json` — the evaluator's own immutable submission records projected for display:
  public results and the frozen preselection only, never hidden scores, harness output or a
  Worker's self-reported claim.

Neither file is a second state store. A fact the Runner does not have is `null` with a gap, a
missing counter is never `0`, and the renderer re-reads the whole projection instead of applying a
delta. The diff summary is recomputed from the worktree on each poll because a live overview must
show the code that is there, not a stale number.
"""

import json
import math
import subprocess
from datetime import datetime, timezone
from pathlib import Path

from coordinator_io import canonical, digest, replace_json

from . import controller as controller_module
from .evaluator import public_reason
from .usage import coverage_or_unknown

MEMBERS_SCHEMA_VERSION = 1
MEMBERS_FILE = "members.v1.json"
EVALUATION_FILE = "evaluation.v1.json"
DIFF_FILE_LIMIT = 20
DIFF_TIMEOUT = 20.0

# Only these submission fields are published. `manifest`, `editReport` and `claimed` stay in the
# evaluator store: a Worker's own label is untrusted metadata and must never read as a score.
_SUBMISSION_FIELDS = ("submissionId", "memberId", "requestId", "state", "acceptedAt",
                      "candidateSha256", "outcome", "score", "reason", "finishedAt",
                      "eligible", "late")


def _now(clock=None):
    return (clock or (lambda: datetime.now(timezone.utc)))().isoformat()


def _finite(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) \
        and math.isfinite(value)


def _run(argv, cwd, timeout):
    completed = subprocess.run(argv, cwd=cwd, stdin=subprocess.DEVNULL,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               timeout=timeout, check=False)
    return completed.returncode, completed.stdout.decode("utf-8", "replace")


def diff_summary(worktree, *, runner=None, limit=DIFF_FILE_LIMIT, timeout=DIFF_TIMEOUT):
    """Bounded `git diff` summary for one member worktree, or `None` when it cannot be read.

    `--numstat` is the code the worker changed against the pinned base commit; untracked files are
    counted, not inlined (their bytes belong to the capture, not to a polled summary). A binary file
    has no line counts and says so instead of contributing `0`.
    """
    call = runner or _run

    def git(*args):
        code, stdout = call(["git"] + list(args), str(worktree), timeout)
        if code != 0:
            raise OSError("git %s failed" % args[0])
        return stdout

    files, insertions, deletions, binary = [], 0, 0, 0
    for line in git("diff", "--numstat", "HEAD").splitlines():
        parts = line.split("\t")
        if len(parts) != 3:
            continue
        added, removed, path = parts
        if added == "-" or removed == "-":
            binary += 1
            files.append({"path": path, "insertions": None, "deletions": None})
            continue
        try:
            added, removed = int(added), int(removed)
        except ValueError:
            continue
        insertions += added
        deletions += removed
        files.append({"path": path, "insertions": added, "deletions": removed})
    untracked = sum(1 for line in git("status", "--porcelain=v1").splitlines()
                    if line.startswith("?? "))
    files.sort(key=lambda row: (-(row["insertions"] or 0) - (row["deletions"] or 0), row["path"]))
    return {
        "source": "git",
        "observedAt": None,
        "filesChanged": len(files) + untracked,
        "trackedFiles": len(files),
        "untrackedFiles": untracked,
        "insertions": insertions,
        "deletions": deletions,
        "binaryFiles": binary,
        "files": files[:limit],
        "truncated": len(files) > limit,
    }


def _usage_row(record):
    """Project a pre-release usage record without inventing a counter it did not carry."""
    if not isinstance(record, dict):
        return None
    tokens = record.get("tokens")
    return {
        "final": False,
        "coverage": coverage_or_unknown(record.get("coverage") or "unknown"),
        "state": record.get("state"),
        "tokens": tokens if isinstance(tokens, int) and not isinstance(tokens, bool) else None,
        "source": record.get("source") or "worker_usage_preserve",
        "observedAt": record.get("observedAt"),
        "gaps": list(record.get("gaps") or []),
    }


def _capture_member(captures, slot_id, member_id):
    row = captures.get(slot_id) or {}
    for member in row.get("members") or []:
        if member.get("memberId") == member_id:
            return member
    return {}


def _empty_facts():
    """What a slot log says before it says anything; used when the log itself is unreadable."""
    return {"runId": None, "phase": None, "members": {}, "usage": {}, "released": {},
            "gaps": []}


def member_rows(*, plan, plan_sha256, bindings, slots, slot_logs, terminal_handles=None,
                captures=None, diff_stat=None, observed_at=None):
    """Build `members.v1.json`.

    The Run/dispatch facts come from the controller's own slot log (`controller.fold`), which is the
    only writer that ever learns them; the capture row fills a gap for a slot whose log was already
    archived. A member the scheduler never reached is a row with `null`s, not a missing row.
    """
    captures = captures or {}
    terminal_handles = terminal_handles or {}
    diff_stat = diff_stat or diff_summary
    observed = observed_at or _now()
    slot_of = {}
    for slot in slots:
        for member_id in slot.get("members") or []:
            slot_of[member_id] = slot
    rows, gaps = [], []
    for member in plan["members"]:
        member_id = member["memberId"]
        slot = slot_of.get(member_id) or {}
        slot_id = slot.get("slotId")
        try:
            facts = controller_module.fold(slot_logs.get(slot_id) or [])
        except Exception as error:  # noqa: BLE001 - a corrupt slot log is a reported gap
            facts = _empty_facts()
            gaps.append({"code": "slot_log_unreadable", "memberId": member_id,
                         "detail": type(error).__name__})
        live = (facts.get("members") or {}).get(member_id) or {}
        captured = _capture_member(captures, slot_id, member_id)
        binding = bindings.get(member_id) or {}
        worktree = captured.get("worktree") or binding.get("path")
        member_gaps = [gap for gap in (facts.get("gaps") or [])
                       if gap.get("memberId") in (None, member_id)]
        diff = None
        if worktree:
            try:
                diff = dict(diff_stat(worktree), observedAt=observed)
            except (OSError, subprocess.SubprocessError, ValueError) as error:
                member_gaps.append({"code": "diff_summary_unavailable",
                                    "memberId": member_id,
                                    "detail": type(error).__name__})
        evidence = captured.get("evidence") or {}
        usage = _usage_row(((captures.get(slot_id) or {}).get("usage") or {}).get(member_id)) \
            or _usage_row((facts.get("usage") or {}).get(member_id))
        rows.append({
            "memberId": member_id,
            "group": member["group"],
            "order": member["order"],
            "slotId": slot_id,
            "runId": facts.get("runId") or captured.get("runId"),
            "dispatchId": live.get("dispatchId") or captured.get("dispatchId"),
            "dispatchState": live.get("state") or captured.get("dispatchState"),
            # The pin the controller asked for and the launch the runtime reported; null when no
            # receipt reached the journal, which is unproven and never the host default.
            "launch": live.get("launch") or captured.get("launch"),
            "controllerTerminal": terminal_handles.get(slot_id),
            "controllerPhase": facts.get("phase") if slot_id else None,
            "worktree": worktree,
            "worktreeSelector": captured.get("worktreeSelector") or binding.get("selector"),
            "head": evidence.get("head"),
            "diffSha256": evidence.get("diffSha256"),
            "diff": diff,
            "usage": usage,
            "release": (facts.get("released") or {}).get(member_id),
            "gaps": member_gaps,
        })
    return {
        "schemaVersion": MEMBERS_SCHEMA_VERSION,
        "kind": "peer_trial_members",
        "trialId": plan["trialId"],
        "planSha256": plan_sha256,
        "observedAt": observed,
        "members": rows,
        "gaps": gaps,
    }


def _public_submission(row):
    record = {field: row.get(field) for field in _SUBMISSION_FIELDS}
    record["eligible"] = row.get("eligible") is True
    record["late"] = row.get("late") is True
    record["score"] = row["score"] if _finite(row.get("score")) else None
    # `archive_summary` keeps the raw harness reason; a projection that leaves the evaluator store
    # must use the same sanitized text as every other public surface.
    record["reason"] = public_reason(row)
    return record


def _ordered(rows, direction):
    """The frozen rule, applied to eligible rows only: score, then earliest acceptance, then hash."""
    if direction == "minimize":
        return sorted(rows, key=lambda row: (row["score"], row["acceptedAt"] or "",
                                             row["candidateSha256"] or ""))
    return sorted(rows, key=lambda row: (-row["score"], row["acceptedAt"] or "",
                                         row["candidateSha256"] or ""))


def evaluation_document(*, plan, plan_sha256, summary, observed_at=None):
    """Build `evaluation.v1.json` from the evaluator's own `archive_summary` document.

    `best` is the frozen preselection when one exists; otherwise it is the same rule the evaluator
    would apply. Hidden material is reported as a boolean only — it is audit evidence, never a
    display score, and it never changes the candidate shown as best.
    """
    observed = observed_at or _now()
    rule = dict(summary.get("rule") or {})
    direction = rule.get("direction")
    gaps = []
    declared = plan.get("selection") or {}
    if direction != declared.get("direction"):
        gaps.append({
            "code": "evaluation_rule_mismatch",
            "detail": "the evaluator's score direction is not the plan's; the plan's rule is kept",
        })
        direction = declared.get("direction")
    submissions = [_public_submission(row) for row in (summary.get("submissions") or [])]
    eligible = [row for row in submissions
                if row["eligible"] and row.get("outcome") == "valid" and row["score"] is not None]
    frozen = summary.get("selection") or None
    best = None
    if isinstance(frozen, dict) and isinstance(frozen.get("candidate"), dict):
        candidate = frozen["candidate"]
        best = {key: candidate.get(key) for key in
                ("submissionId", "memberId", "score", "acceptedAt", "finishedAt",
                 "candidateSha256")}
        best["score"] = best["score"] if _finite(best.get("score")) else None
        best["source"] = "frozen_selection"
        known = {row["submissionId"] for row in submissions}
        if best["submissionId"] not in known:
            gaps.append({"code": "evaluation_selection_unmatched",
                         "submissionId": best["submissionId"],
                         "detail": "the frozen candidate is not among the projected submissions"})
    elif eligible:
        chosen = _ordered(eligible, direction)[0]
        best = {"submissionId": chosen["submissionId"], "memberId": chosen["memberId"],
                "score": chosen["score"], "acceptedAt": chosen["acceptedAt"],
                "finishedAt": chosen["finishedAt"],
                "candidateSha256": chosen["candidateSha256"], "source": "declared_rule"}
    per_member = {}
    for row in eligible:
        current = per_member.get(row["memberId"])
        if current is None or _ordered([current, row], direction)[0] is row:
            per_member[row["memberId"]] = row
    return {
        "schemaVersion": MEMBERS_SCHEMA_VERSION,
        "kind": "peer_trial_evaluation",
        "trialId": plan["trialId"],
        "planSha256": plan_sha256,
        "observedAt": observed,
        "adapter": plan.get("evaluator") or None,
        "rule": {"direction": direction, "tieBreak": list(declared.get("tieBreak") or [])},
        "submissions": submissions,
        "counts": {
            "submissions": len(submissions),
            "finished": sum(1 for row in submissions if row["state"] == "finished"),
            "eligible": len(eligible),
        },
        "best": best,
        "perMember": [
            {key: row[key] for key in ("memberId", "submissionId", "score", "acceptedAt",
                                       "finishedAt")}
            for row in per_member.values()
        ],
        "selection": (None if not isinstance(frozen, dict) else {
            "frozen": True,
            "selectionHash": frozen.get("selectionHash"),
            "frozenAt": frozen.get("frozenAt"),
        }),
        "hidden": {"recorded": summary.get("hidden") is not None},
        "gaps": gaps,
    }


def write(state_dir, filename, document):
    """Replace one projection atomically; the digest is what the caller records."""
    path = Path(state_dir) / filename
    replace_json(path, document)
    return {"path": str(path), "sha256": digest(canonical(document))}


def read(state_dir, filename):
    """Read a projection back; `None` when it is absent or not a JSON object."""
    path = Path(state_dir) / filename
    try:
        value = json.loads(path.read_bytes().decode("utf-8"))
    except (OSError, UnicodeDecodeError, ValueError):
        return None
    return value if isinstance(value, dict) else None
