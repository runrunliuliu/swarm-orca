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
GENERATIONS_SCHEMA_VERSION = 1
GENERATIONS_FILE = "generations.v1.json"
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


# -- generations.v1.json (peer-long-horizon §4.1.4, issue #609 / M1b) ---------------------
#
# `members.v1.json` keeps describing the *current* generation only — old Overview clients strip
# unknown fields, so per-generation history gets its own file instead of new keys on the member
# row. One row per `(slotId, memberId, generation)` the slot log proves: the Dispatch it ran
# under, when it started and why it ended, the usage the scheduler's per-generation capture
# recorded, and the branch/head/merge verdict the integrator journal can tie back to it.

# `generation_retired`/`generation_released` are rotation bookkeeping, not endings: they only
# guarantee the row exists. `generation_released`/`retired` and member `cutoff` carry no
# generation field of their own where noted, so they bind to the live generation at that point.
# integrator.jsonl `type` -> the `mergeStatus` a generation row reports when no verdict
# record exists for its posts. Verdicts (`merge_ok`/`merge_conflict`/`merge_fail`) are
# matched directly; `patch_summary_skipped` and `rejected_*` are terminal for that post but
# say nothing about a merge, so they collapse to `skipped`/`rejected`.


def _generation_events(records):
    """Fold one slot log into `{(memberId, generation): row}` lifecycle facts, in file order.

    `fold()` keeps only each member's *latest* generation, which is exactly what
    `members.v1.json` needs and not enough here: this scan keeps every `worker_started` and
    the first ending event (`completion`/`generation_ended`/`cutoff`/`generation_frozen`)
    per generation. A member-scoped `cutoff` carries no generation field, so it binds to the
    generation the member was running at that point in the log.
    """
    rows, current = {}, {}

    def row_for(member, generation):
        key = (member, generation)
        row = rows.get(key)
        if row is None:
            row = {"memberId": member, "generation": generation, "dispatchId": None,
                   "taskId": None, "startedAt": None, "endedAt": None,
                   "exitReason": None}
            rows[key] = row
        return row

    for record in records:
        event = record.get("event")
        details = record.get("details") or {}
        member = details.get("memberId")
        if not member:
            continue
        observed = record.get("observedAt")
        if event == "worker_started":
            generation = details.get("generation") or 1
            current[member] = generation
            row = row_for(member, generation)
            row["dispatchId"] = details.get("dispatchId")
            row["taskId"] = details.get("taskId")
            row["startedAt"] = observed
        elif event in ("completion", "generation_ended", "generation_frozen"):
            generation = details.get("generation") or current.get(member, 1)
            row = row_for(member, generation)
            if row["endedAt"] is None:
                row["endedAt"] = observed
                row["exitReason"] = details.get("reason") or event
        elif event == "cutoff":
            row = row_for(member, current.get(member, 1))
            if row["endedAt"] is None:
                row["endedAt"] = observed
                row["exitReason"] = details.get("reason") or "cutoff"
        elif event in ("generation_released", "generation_retired"):
            row_for(member, details.get("generation") or current.get(member, 1))
    return rows


def _generation_bundle(state_dir, slot_id, member_id, generation):
    return (Path(state_dir) / "generations" / slot_id / member_id
            / ("gen-%d" % generation))


def _generation_usage(bundle, *, ended):
    """The captured `usage.json` projected like `_usage_row`; absent stays an honest unknown."""
    unknown = {"final": False, "coverage": "unknown", "tokens": None,
               "observedAt": None, "captured": False, "gaps": []}
    try:
        record = json.loads((bundle / "usage.json").read_bytes().decode("utf-8"))
    except (OSError, UnicodeDecodeError, ValueError):
        state = "not_captured" if ended else "in_flight"
        return dict(unknown, state=state,
                    gaps=["generation_capture_missing" if ended
                          else "generation_in_flight"])
    if not isinstance(record, dict):
        return dict(unknown, state="unreadable",
                    gaps=["generation_usage_unreadable"])
    tokens = record.get("tokens")
    return {"final": record.get("final"),
            "coverage": coverage_or_unknown(record.get("coverage")),
            "state": record.get("state"),
            "tokens": tokens if isinstance(tokens, int)
                      and not isinstance(tokens, bool) else None,
            "observedAt": record.get("observedAt"),
            "captured": True,
            "gaps": list(record.get("gaps") or [])}


def _generation_head(bundle):
    """The worktree HEAD the capture froze; only a full sha is evidence."""
    try:
        head = (bundle / "git" / "head.txt").read_text(
            encoding="utf-8").strip()
    except OSError:
        return None
    if len(head) == 40 and all(char in "0123456789abcdef" for char in head):
        return head
    return None


def _integrator_records(state_dir):
    """Parsed `integrator.jsonl` rows plus a corrupt-line count; missing file is empty."""
    try:
        from . import integrator as integrator_module
        name = integrator_module.INTEGRATOR_JOURNAL
    except Exception:  # the journal name is stable even before the module is importable
        name = "integrator.jsonl"
    records, corrupt = [], 0
    try:
        lines = (Path(state_dir) / name).read_text(encoding="utf-8").splitlines()
    except OSError:
        return records, corrupt
    for line in lines:
        line = line.strip()
        if not line:
            continue
        try:
            value = json.loads(line)
        except ValueError:
            corrupt += 1
            continue
        if isinstance(value, dict):
            records.append(value)
    return records, corrupt


def _merge_status(records):
    """Last matched integrator record -> (`mergeStatus`, `branch`); none -> (`none`, None).

    Verdict records (`merge_ok`/`merge_conflict`/`merge_fail`) win over bookkeeping no matter
    where they sit in the matched set — a `patch_summary_skipped` duplicate sharing the sha
    must never overwrite a real merge verdict. With no verdict, an unmatched
    `patch_summary_enqueued` is `pending`, a `rejected_*` verdict is `rejected` and a
    `patch_summary_skipped` duplicate is `skipped` — the post-level truth, never a guess
    about a merge that was not journaled.
    """
    if not records:
        return "none", None
    branch = None
    for record in reversed(records):
        if record.get("sourceBranch"):
            branch = record["sourceBranch"]
            break
    for record in reversed(records):
        kind = record.get("type")
        if kind in ("merge_ok", "merge_conflict", "merge_fail"):
            return kind, branch
    kind = records[-1].get("type")
    if kind == "patch_summary_enqueued":
        return "pending", branch
    if isinstance(kind, str) and kind.startswith("rejected_"):
        return "rejected", branch
    if kind == "patch_summary_skipped":
        return "skipped", branch
    return "unknown", branch


def _capture_fallback(captures, slot_id, member_id, dispatch_id):
    """The slot's final member capture as `(usage, head)` for a generation bundle that is
    missing — only when it provably belongs to *this* Dispatch.

    A trial cutoff can end the last generation before `_service_generations` captures its
    bundle; `teardown.capture_slot` still records the same Dispatch's usage receipt and git
    head, and those measured facts must survive into the projection instead of degrading to
    `not_captured`. The member-level capture names one Dispatch per member, so the
    `dispatchId` equality is what keeps an earlier generation from inheriting the final
    one's numbers.
    """
    row = (captures or {}).get(slot_id) or {}
    member = next((item for item in row.get("members") or []
                   if item.get("memberId") == member_id
                   and item.get("dispatchId") == dispatch_id), None)
    if member is None:
        return None, None
    usage = _usage_row((row.get("usage") or {}).get(member_id))
    if usage is not None:
        usage = dict(usage, captured=True, via="slot_capture")
    evidence = member.get("evidence") or {}
    head = evidence.get("head")
    if not (isinstance(head, str) and len(head) == 40
            and all(char in "0123456789abcdef" for char in head)):
        head = None
    return usage, head


def generation_rows(*, plan, plan_sha256, slots, slot_logs, state_dir, captures=None,
                    observed_at=None):
    """Build `generations.v1.json`: one row per `(slotId, memberId, generation)`.

    Lifecycle facts come from each slot's own `controller.jsonl` scan (every generation,
    not just the live one `fold` keeps); usage/head come from the scheduler's per-generation
    capture bundle under `<stateDir>/generations/`, falling back to the slot's final member
    capture (`captures`, keyed by slotId) when the bundle is missing but its Dispatch is
    provably the captured one — a cutoff can end the last generation before its bundle is
    written. Branch and `mergeStatus` come from `integrator.jsonl`, joined through the
    `patch_summary` post: the `patch_summary_enqueued` record names `authorDispatchId`, and
    every later record for that post (`merge_ok`, `merge_conflict`, `merge_fail`,
    `patch_summary_skipped`, `rejected_*`) carries the same `postId` — so a duplicate post
    for the same sha under a *different* postId can never overwrite this generation's
    verdict, and two Dispatches sharing a sha cannot cross-attribute.
    """
    observed = observed_at or _now()
    groups = {member["memberId"]: member["group"] for member in plan["members"]}
    merge_records, corrupt = _integrator_records(state_dir)
    merge_outcomes = {}
    for record in merge_records:
        kind = record.get("type")
        if isinstance(kind, str):
            merge_outcomes[kind] = merge_outcomes.get(kind, 0) + 1
    # postId -> the Dispatch that authored the patch_summary post, for the verdict join.
    post_dispatch = {record.get("postId"): record.get("authorDispatchId")
                     for record in merge_records
                     if record.get("type") == "patch_summary_enqueued"
                     and isinstance(record.get("postId"), str)}
    gaps = []
    if corrupt:
        gaps.append({"code": "integrator_journal_unreadable", "count": corrupt})
    rows = []
    for slot in slots:
        slot_id = slot["slotId"]
        events = _generation_events(slot_logs.get(slot_id) or [])
        for (member_id, generation), facts in sorted(
                events.items(), key=lambda item: (item[0][0], item[0][1])):
            bundle = _generation_bundle(state_dir, slot_id, member_id, generation)
            ended = facts["endedAt"] is not None
            usage = _generation_usage(bundle, ended=ended)
            head = _generation_head(bundle)
            if ended and (usage.get("captured") is not True or head is None):
                fallback_usage, fallback_head = _capture_fallback(
                    captures, slot_id, member_id, facts["dispatchId"])
                if usage.get("captured") is not True and fallback_usage is not None:
                    usage = fallback_usage
                if head is None and fallback_head is not None:
                    head = fallback_head
            dispatch_id = facts["dispatchId"]
            own_post_ids = {post_id for post_id, author in post_dispatch.items()
                            if author == dispatch_id}
            matched = [record for record in merge_records
                       if (dispatch_id and record.get("authorDispatchId") == dispatch_id)
                       or (isinstance(record.get("postId"), str)
                           and record["postId"] in own_post_ids)]
            status, branch = _merge_status(matched)
            rows.append({
                "slotId": slot_id,
                "memberId": member_id,
                "group": groups.get(member_id),
                "generation": generation,
                "dispatchId": facts["dispatchId"],
                "taskId": facts["taskId"],
                "startedAt": facts["startedAt"],
                "endedAt": facts["endedAt"],
                "exitReason": facts["exitReason"],
                "usage": usage,
                "branch": branch,
                "headSha": head,
                "mergeStatus": status,
            })
    return {
        "schemaVersion": GENERATIONS_SCHEMA_VERSION,
        "kind": "peer_trial_generations",
        "trialId": plan["trialId"],
        "planSha256": plan_sha256,
        "observedAt": observed,
        "generations": rows,
        "mergeOutcomes": merge_outcomes,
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
