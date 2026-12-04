"""`trial-summary.json`: one fixed document for the whole trial, with gaps left as gaps.

The summary is assembled from the journal, the slot logs, the capture manifest and the archive
receipt — not re-derived at the end. The rule that matters most is the one the design repeats: a
missing usage counter, transcript coverage or archive step is `None`/`unknown`, never `0`, and a
pre-stop snapshot is labelled `provisional`.
"""

from coordinator_io import canonical, digest, replace_json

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


def build(*, plan, plan_sha256, launch_id, state, resolved, started_at, finished_at,
          working_dir, archive_dir, control_plane, members, reservations, usage, evaluator,
          board, gaps, archive, selection, termination=None):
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
