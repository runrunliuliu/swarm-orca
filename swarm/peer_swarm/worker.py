"""The Worker-facing evaluator entry: a bound identity and a public-only answer.

A Worker may only call the member-scoped operations (`submit`, `status`, `result`); `cutoff`,
`drain`, `select`, `freeze_selection`, `record_hidden` and `archive_summary` belong to the trusted
controller and are not reachable from this module. Two rules make that true rather than stated:

1. **The identity is not the Worker's to choose.** A Run owner (the controller) writes one binding
   document into the member's own worktree Git directory before dispatching it. The binding names
   the trial, that Run, the member, and the evaluator store root/config; the entry reads it and
   passes the tuple to the store, which refuses anything outside the registered binding
   (`evaluator_member_mismatch`). Explicit `--trial/--run/--member` flags exist for an operator or
   a test, and they may only *agree* with a binding — a disagreement is refused rather than
   preferred.
2. **The answer is projected, not passed through.** Every reply is built from an allowlist of the
   protocol's public fields. A field the store adds later — harness output, process evidence, hidden
   scores — cannot appear here by accident, and a harness's own `invalid` text is replaced with the
   fixed `harness_reported_invalid` label by the store before it reaches this projection.

This is not an isolation boundary. It runs with the Worker's own UID, so a same-UID candidate can
still read sibling worktrees, the store and the binding file directly (Tier 1 is cooperative). What
it guarantees is the protocol's answer: another member's submission is refused, and nothing the
store keeps privately is printed.
"""

import json
import os
import subprocess
import sys
from pathlib import Path

from coordinator_io import replace_json

from . import PROTOCOL_VERSION
from . import adapters as adapters_module
from . import config as config_module
from .errors import Refusal, refuse
from .evaluator import Evaluator, public_reason

# One binding per worktree, living in that worktree's own Git directory: not in the tree (which
# would show up in the candidate's diff/untracked evidence) and not in the shared common directory
# (which every other member's worktree reads and writes).
BINDING_FILE = "peer-evaluator-binding.json"
BINDING_SCHEMA_VERSION = 1
BINDING_FIELDS = ("schemaVersion", "trialId", "runId", "memberId", "evaluatorRoot",
                  "evaluatorConfig", "entry")

SUBMIT_FIELDS = ("submissionId", "requestId", "memberId", "state", "acceptedAt", "replayed",
                 "contentVerified", "candidateSha256", "manifest", "editReport")
STATUS_FIELDS = ("schemaVersion", "trialId", "runId", "memberId", "cutoffAt", "cutoffReached",
                 "queue")
STATUS_ROW_FIELDS = ("submissionId", "requestId", "state", "acceptedAt", "outcome", "score",
                     "reason", "finishedAt", "eligible")
RESULT_FIELDS = ("schemaVersion", "submissionId", "state", "outcome", "score", "metric", "reason",
                 "acceptedAt", "finishedAt", "candidateSha256", "eligible")


def _text(value, code, field):
    if not isinstance(value, str) or not value:
        refuse(code, field=field)
    return value


def _run(argv, cwd=None):
    completed = subprocess.run(argv, cwd=cwd, stdin=subprocess.DEVNULL,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
    return completed.returncode, completed.stdout.decode("utf-8", "replace"), \
        completed.stderr.decode("utf-8", "replace")


def git_directory(worktree, *, git="git", runner=None):
    """The worktree's own Git directory, or `None` when it is not a resolved worktree.

    `--absolute-git-dir` (not `--git-dir`) is the point: a linked worktree's Git directory is not
    the repository's common directory, and the shared one must not be written by a Worker entry.
    """
    runner = runner or _run
    code, stdout, _stderr = runner([git, "-C", str(worktree), "rev-parse", "--absolute-git-dir"],
                                   None)
    if code != 0:
        return None
    value = stdout.strip()
    if not value or not os.path.isabs(value):
        return None
    return Path(value)


def binding_path(worktree, *, git="git", runner=None):
    directory = git_directory(worktree, git=git, runner=runner)
    return None if directory is None else directory / BINDING_FILE


def write_binding(worktree, *, trial_id, run_id, member_id, root, config, entry=None,
                  git="git", runner=None):
    """Write this member's binding into its own worktree Git directory; idempotent.

    Written by the Run owner before the Worker starts, so the Worker never has to be told its own
    member id in a prompt — and never gets to pick one. Re-writing the same binding is a no-op; a
    different one is refused, because a member belongs to exactly one Run of one trial.
    """
    target = binding_path(worktree, git=git, runner=runner)
    if target is None:
        # No path in the details: an evaluator refusal is safe to hand back to a Worker, and a host
        # path is not part of the protocol (the Worker already knows its own worktree).
        refuse("evaluator_binding_unavailable", reason="worktree_not_resolved")
    document = {"schemaVersion": BINDING_SCHEMA_VERSION,
                "trialId": _text(trial_id, "evaluator_binding_invalid", "trialId"),
                "runId": _text(run_id, "evaluator_binding_invalid", "runId"),
                "memberId": _text(member_id, "evaluator_binding_invalid", "memberId"),
                "evaluatorRoot": _absolute(root, "evaluatorRoot"),
                "evaluatorConfig": _absolute(config, "evaluatorConfig"),
                "entry": None if entry is None else _absolute(entry, "entry")}
    if target.exists():
        previous = read_binding(target)
        if previous != document:
            refuse("evaluator_binding_conflict", reason="second_binding_differs")
        return previous
    replace_json(target, document)
    return document


def _absolute(value, field):
    text = _text(value, "evaluator_binding_invalid", field)
    if not os.path.isabs(text):
        refuse("evaluator_binding_invalid", field=field, reason="absolute_path_required")
    return text


def read_binding(target):
    """Read one binding document; a malformed or incomplete one is refused by name."""
    try:
        document = json.loads(Path(target).read_bytes().decode("utf-8"))
    except FileNotFoundError:
        refuse("evaluator_binding_missing", reason="binding_file_missing")
    except (UnicodeDecodeError, ValueError):
        refuse("evaluator_binding_invalid", reason="not_json")
    except OSError:
        refuse("evaluator_binding_unavailable", reason="unreadable")
    if not isinstance(document, dict) or document.get("schemaVersion") != BINDING_SCHEMA_VERSION:
        refuse("evaluator_binding_invalid", reason="unsupported_schema")
    unknown = sorted(set(document) - set(BINDING_FIELDS))
    if unknown:
        refuse("evaluator_binding_invalid", fields=unknown)
    for field in ("trialId", "runId", "memberId", "evaluatorRoot", "evaluatorConfig"):
        _text(document.get(field), "evaluator_binding_invalid", field)
    return document


def identity(*, worktree=None, binding=None, trial_id=None, run_id=None, member_id=None,
             git="git", runner=None):
    """Resolve the caller's identity, and the store locators, from a binding or explicit flags.

    Neither source alone is trusted to override the other: an explicit triple that disagrees with
    the binding is `evaluator_identity_conflict`, so "the Worker passed different ids" can never
    quietly turn into submitting as someone else.
    """
    document = None
    if binding is not None:
        # An explicitly named binding must exist: the caller asserted where the identity is.
        document = read_binding(binding)
    elif worktree is not None:
        target = binding_path(worktree, git=git, runner=runner)
        # A worktree without a binding is "no binding", not a broken one: the controller records
        # `evaluator_binding_unwritten` in that case, and an operator may still pass the tuple
        # explicitly (a test does exactly that).
        if target is not None and target.exists():
            document = read_binding(target)
    explicit = {"trialId": trial_id, "runId": run_id, "memberId": member_id}
    if document is None:
        if not all(explicit.values()):
            refuse("evaluator_binding_missing",
                   reason="binding_required_without_explicit_identity")
        return {"trialId": trial_id, "runId": run_id, "memberId": member_id,
                "evaluatorRoot": None, "evaluatorConfig": None}
    for field, value in explicit.items():
        if value is not None and value != document[field]:
            refuse("evaluator_identity_conflict", field=field)
    return document


def client(binding_document, *, root=None, config=None):
    """The evaluator handle these locators name: same store, same adapter, same contract."""
    root_path = root or binding_document.get("evaluatorRoot")
    config_value = config or binding_document.get("evaluatorConfig")
    if not root_path or not config_value:
        refuse("evaluator_binding_invalid", reason="root_and_config_required")
    try:
        document = json.loads(Path(config_value).read_bytes().decode("utf-8"))
    except FileNotFoundError:
        refuse("evaluator_config_invalid", reason="config_file_missing")
    except (UnicodeDecodeError, ValueError):
        refuse("evaluator_config_invalid", reason="config_file_not_json")
    except OSError:
        refuse("evaluator_config_invalid", reason="config_file_unreadable")
    settings = config_module.validate(document)
    declared = {"adapter": settings["adapter"]["name"], "version": settings["adapter"]["version"]}
    adapter = adapters_module.for_evaluator(declared, settings["adapterConfig"])
    return Evaluator(root_path, config=settings, adapter=adapter, config_path=config_value)


def _project(source, fields):
    return {field: source[field] for field in fields if field in source}


def submit(client_, *, files, request_id, candidate_sha256=None, claimed=None,
           trial_id, run_id, member_id):
    """Admit one candidate and return the public admission document only."""
    request = {"schemaVersion": PROTOCOL_VERSION, "trialId": trial_id,
               "runId": run_id, "memberId": member_id, "requestId": request_id,
               "files": list(files)}
    if candidate_sha256 is not None:
        request["candidateSha256"] = candidate_sha256
    if claimed is not None:
        request["claimed"] = claimed
    result = client_.submit(request)
    document = _project(result, SUBMIT_FIELDS)
    # `claimed` is echoed only as the trusted/scored markers: the Worker's own label is stored
    # untrusted metadata, and returning it would invite reading it as a score.
    if "claimed" in result:
        document["claimed"] = {"trusted": False, "scored": False}
    return document


def status(client_, *, trial_id, run_id, member_id):
    result = client_.status(trial_id=trial_id, run_id=run_id, member_id=member_id)
    document = _project(result, STATUS_FIELDS)
    document["submissions"] = [_project(row, STATUS_ROW_FIELDS)
                               for row in result.get("submissions") or []]
    return document


def result(client_, *, trial_id, run_id, member_id, submission_id):
    value = client_.result(trial_id=trial_id, run_id=run_id, member_id=member_id,
                           submission_id=submission_id)
    document = _project(value, RESULT_FIELDS)
    document["reason"] = public_reason(value)
    return document


def entry_argv(python, entry, *, verb, binding=None, worktree=None, **options):
    """The exact command line a controller may put in front of a Worker."""
    argv = [python, str(entry), verb]
    if binding:
        argv += ["--binding", str(binding)]
    if worktree:
        argv += ["--worktree", str(worktree)]
    for name, value in sorted(options.items()):
        flag = "--" + name.replace("_", "-")
        if isinstance(value, (list, tuple)):
            for item in value:
                argv += [flag, str(item)]
        elif value is not None:
            argv += [flag, str(value)]
    return argv


def default_entry():
    return Path(__file__).resolve().parent.parent / "peer_evaluator.py"


def default_python():
    return sys.executable
