"""`trial-summary.json`: one fixed document for the whole trial, with gaps left as gaps.

The summary is assembled from the journal, the slot logs, the capture manifest and the archive
receipt — not re-derived at the end. The rule that matters most is the one the design repeats: a
missing usage counter, transcript coverage or archive step is `None`/`unknown`, never `0`, and a
pre-stop snapshot is labelled `provisional`.
"""

from coordinator_io import canonical, digest, replace_json

from . import usage as usage_module
from .errors import refuse

SUMMARY_SCHEMA_VERSION = 1


def member_row(*, member, binding, run_id, controller_terminal, dispatch, usage, release,
               evidence, gaps, launch=None):
    return {
        "memberId": member["memberId"],
        "group": member["group"],
        "order": member["order"],
        "runId": run_id,
        "controllerTerminal": controller_terminal,
        "worktree": binding.get("path"),
        "worktreeSelector": binding.get("selector"),
        "headAtCapture": evidence.get("head") if evidence else None,
        "dispatchId": dispatch.get("dispatchId"),
        "dispatchState": dispatch.get("state"),
        # The launch pin the controller asked for and the launch the runtime reported. `effective`
        # is null when there is no receipt, which is an unproven launch, not a host default.
        "launch": launch,
        "providerSession": None,
        "usage": usage,
        "release": release,
        "gaps": list(gaps),
    }


def generations_summary(rows, merge_outcomes=None):
    """Aggregate `generations.v1.json` rows into the `trial-summary.json` `generations` block.

    The frozen `usage` contract applies across generations exactly as across members: `tokens`
    sums only measured non-null values, every generation without one is named in
    `unmeasuredGenerations`/gaps — never folded into a fabricated `0` — and `coverage` is the
    weakest honest arm (`exact` only when every generation was captured exact, `partial` when
    at least one was, `unknown` when none was).
    """
    rows = [row for row in (rows or []) if isinstance(row, dict)]
    usages = [row.get("usage") or {} for row in rows]

    def measured(usage):
        tokens = usage.get("tokens")
        return isinstance(tokens, int) and not isinstance(tokens, bool)

    captured = [usage for usage in usages if usage.get("captured") is True]
    coverages = [usage_module.coverage_or_unknown(usage.get("coverage"))
                 for usage in captured]
    token_rows = [usage for usage in usages if measured(usage)]
    unmeasured = [{"slotId": row.get("slotId"), "memberId": row.get("memberId"),
                   "generation": row.get("generation")}
                  for row, usage in zip(rows, usages) if not measured(usage)]
    if not rows or not captured:
        coverage = "unknown"
    elif len(captured) == len(rows) and all(item == "exact" for item in coverages):
        coverage = "exact"
    elif any(item in ("exact", "partial") for item in coverages):
        coverage = "partial"
    else:
        coverage = "unknown"
    # Merge counts come from the integrator journal's own record types, not from the
    # per-generation `mergeStatus` projection: a skipped duplicate or an unmatched post
    # must not read as a merge outcome, and one generation's last status must not hide
    # another's verdict.
    merge = {"merge_ok": 0, "merge_conflict": 0, "merge_fail": 0,
             "enqueued": 0, "rejected": 0, "skipped": 0}
    if merge_outcomes is None:
        merge_outcomes = {}
        for row in rows:
            status = row.get("mergeStatus")
            if status in ("merge_ok", "merge_conflict", "merge_fail"):
                merge_outcomes[status] = merge_outcomes.get(status, 0) + 1
            elif status == "pending":
                merge_outcomes["patch_summary_enqueued"] = \
                    merge_outcomes.get("patch_summary_enqueued", 0) + 1
            elif status == "rejected":
                merge_outcomes["rejected_x"] = merge_outcomes.get("rejected_x", 0) + 1
            elif status == "skipped":
                merge_outcomes["patch_summary_skipped"] = \
                    merge_outcomes.get("patch_summary_skipped", 0) + 1
    for kind, count in merge_outcomes.items():
        if kind in ("merge_ok", "merge_conflict", "merge_fail"):
            merge[kind] += count
        elif kind == "patch_summary_enqueued":
            merge["enqueued"] += count
        elif kind == "patch_summary_skipped":
            merge["skipped"] += count
        elif isinstance(kind, str) and kind.startswith("rejected_"):
            merge["rejected"] += count
    gaps = []
    if unmeasured:
        gaps.append({"code": "generation_usage_unmeasured", "count": len(unmeasured),
                     "generations": unmeasured[:32]})
    if len(rows) > len(captured):
        gaps.append({"code": "generation_usage_not_captured",
                     "count": len(rows) - len(captured)})
    return {
        "totalGenerations": len(rows),
        "endedGenerations": sum(1 for row in rows if row.get("endedAt")),
        "inFlightGenerations": sum(1 for row in rows if not row.get("endedAt")),
        "usage": {"final": False, "coverage": coverage,
                  "tokens": (sum(usage["tokens"] for usage in token_rows)
                             if token_rows else None),
                  "generationsCaptured": len(captured),
                  "generationsWithTokens": len(token_rows)},
        "merge": merge,
        "gaps": gaps,
    }


def build(*, plan, plan_sha256, launch_id, state, resolved, started_at, finished_at,
          working_dir, archive_dir, control_plane, members, reservations, usage, evaluator,
          board, gaps, archive, selection, termination=None, generations=None):
    document = {
        "schemaVersion": SUMMARY_SCHEMA_VERSION,
        "kind": "peer_trial_summary",
        "trialId": plan["trialId"],
        "launchId": launch_id,
        "planSha256": plan_sha256,
        "state": state,
        "resolved": resolved,
        "plan": plan,
        "startedAt": started_at,
        "finishedAt": finished_at,
        "workingDir": str(working_dir),
        "archiveDir": str(archive_dir),
        "controlPlane": control_plane,
        "members": members,
        "reservations": reservations,
        "usage": usage,
        "evaluator": evaluator,
        "board": board,
        "selection": selection,
        "termination": termination or {"reason": "unknown", "slots": {}},
        "generations": generations,
        "isolationTier": "tier1-cooperative",
        "gaps": list(gaps),
        "archive": archive,
    }
    validate(document)
    return document


def validate(document):
    """The invariants a reader can rely on; a summary that breaks one is not written."""
    if document.get("schemaVersion") != SUMMARY_SCHEMA_VERSION:
        refuse("peer_summary_invalid", field="schemaVersion")
    usage = document.get("usage") or {}
    if usage.get("final") is not False:
        refuse("peer_summary_invalid", field="usage.final",
               reason="a pre-release snapshot is never final")
    for member_id, row in (usage.get("members") or {}).items():
        if "tokens" in row and row["tokens"] is not None \
                and not isinstance(row["tokens"], (int, float)):
            refuse("peer_summary_invalid", field="usage.members." + str(member_id))
        if "tokens" not in row:
            refuse("peer_summary_invalid", field="usage.members." + str(member_id),
                   reason="unknown_must_be_null_not_absent")
        if not row.get("receipt") and row.get("tokens") is not None:
            refuse("peer_summary_invalid", field="usage.members." + str(member_id),
                   reason="no_receipt_but_a_number")
    members = document.get("members")
    if not isinstance(members, list) or len(members) != document["resolved"]["peers"]:
        refuse("peer_summary_invalid", field="members",
               reason="one_row_per_planned_member")
    ids = [row["memberId"] for row in members]
    if len(set(ids)) != len(ids):
        refuse("peer_summary_invalid", field="members", reason="duplicate_member")
    for row in members:
        launch = row.get("launch")
        if launch is None:
            continue
        if not isinstance(launch, dict) or not isinstance(launch.get("requested"), dict):
            refuse("peer_summary_invalid", field="members.launch",
                   reason="requested_launch_required", memberId=row["memberId"])
        if launch.get("effective") is not None and not isinstance(launch["effective"], dict):
            refuse("peer_summary_invalid", field="members.launch.effective",
                   reason="object_or_null_required", memberId=row["memberId"])
    archive = document.get("archive") or {}
    if archive.get("state") == "archived" and archive.get("issue") is not None:
        # An issue number is never invented for a trial that has none.
        if not isinstance(archive["issue"], int) or archive["issue"] <= 0:
            refuse("peer_summary_invalid", field="archive.issue")
    termination = document.get("termination")
    if not isinstance(termination, dict) or not isinstance(termination.get("reason"), str):
        refuse("peer_summary_invalid", field="termination",
               reason="termination_reason_required")
    if not isinstance(termination.get("slots"), dict):
        refuse("peer_summary_invalid", field="termination.slots")
    generations = document.get("generations")
    if generations is not None:
        if not isinstance(generations, dict) \
                or not isinstance(generations.get("totalGenerations"), int):
            refuse("peer_summary_invalid", field="generations",
                   reason="totalGenerations_required")
        gen_usage = generations.get("usage") or {}
        if "tokens" not in gen_usage:
            refuse("peer_summary_invalid", field="generations.usage",
                   reason="unknown_must_be_null_not_absent")
    return document


def write(path, document):
    replace_json(path, document)
    return {"path": str(path), "sha256": digest(canonical(document))}


def report(document):
    """The archive's `report.md`: facts and gaps, no score claim the Runner cannot support."""
    lines = [
        "# Peer trial %s" % document["trialId"],
        "",
        "- launch: `%s`" % document["launchId"],
        "- plan sha256: `%s`" % document["planSha256"],
        "- state: `%s`" % document["state"],
        "- peers/runs/worktrees: %d/%d/%d" % (
            document["resolved"]["peers"], document["resolved"]["runs"],
            document["resolved"]["worktrees"]),
        "- worker limit / controller limit: %d/%d" % (
            document["resolved"]["workerLimit"], document["resolved"]["controllerLimit"]),
        "- started: %s" % document["startedAt"],
        "- finished: %s" % (document["finishedAt"] or "unknown"),
        "- isolation: %s (cooperative, not a security boundary)" % document["isolationTier"],
        "- termination: %s" % (document.get("termination") or {}).get("reason", "unknown"),
        # A frozen summary need not carry the plan (the archive renders whatever the capture froze);
        # a missing plan is `unknown`, never a crash or an invented pin.
        "- worker launch pin (plan): %s" % _launch_text(
            (document.get("plan") or {}).get("runtime")),
        "",
        "## Members",
        "",
        "| member | run | dispatch | state | usage | release |",
        "| --- | --- | --- | --- | --- | --- |",
    ]
    for row in document["members"]:
        lines.append("| %s | %s | %s | %s | %s | %s |" % (
            row["memberId"], row["runId"] or "unknown", row["dispatchId"] or "unknown",
            row["dispatchState"] or "unknown",
            (row["usage"] or {}).get("coverage", "unknown"),
            (row["release"] or {}).get("state", "unknown")))
    lines += ["", "## Worker launches", "",
              "The pin is what the plan authorized; effective is what the runtime reported, and",
              "`unproven` means no launch receipt reached the journal.", "",
              "| member | effective launch |", "| --- | --- |"]
    for row in document["members"]:
        effective = ((row.get("launch") or {}).get("effective"))
        lines.append("| %s | %s |" % (
            row["memberId"],
            _launch_text(effective) if isinstance(effective, dict) else "unproven"))

    lines += ["", "## Gaps", ""]
    if not document["gaps"]:
        lines.append("No gaps recorded.")
    for gap in document["gaps"]:
        lines.append("- `%s`: %s" % (gap.get("code"), gap.get("detail") or gap.get("memberId") or ""))
    lines += ["", "## Usage", "",
              "Pre-release snapshots only; a missing counter is `null`, never `0`.", ""]
    return "\n".join(lines) + "\n"


def _launch_text(config):
    """One launch pin as `field=value` pairs in plan order; an absent field is simply absent."""
    if not isinstance(config, dict):
        return "unknown"
    parts = ["%s=%s" % (field, config[field])
             for field in ("agent", "model", "effort", "backendVariant")
             if config.get(field) is not None]
    return ", ".join(parts) if parts else "unpinned"
