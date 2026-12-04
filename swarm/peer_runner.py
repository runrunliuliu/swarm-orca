#!/usr/bin/env python3
"""The supervised Peer trial scheduler entry (`orchestration.peer.v1` starts this process).

The bridge hands it exactly the frozen argument set — launch id, plan file, state directory,
control-plane URL and bearer file path — and this module resolves the rest from the pinned plan and
the deployment policy, never from a default:

* `runtime.cli` names the version-matched `orca` executable used for native calls;
* the archive root comes from `--archive-dir`, else `PEER_TRIAL_ARCHIVE_DIR`; the bridge's frozen
  scheduler argv does not carry the launch request's archive directory, so the deployment pins it
  in the scheduler policy and a mismatch is reported as a gap rather than guessed;
* the optional usage binding comes from the `PEER_TRIAL_USAGE_*` names below. Without it usage is
  `unknown` with a gap — never `0`.

Exit status: `0` only when the trial reached `archived`; `1` for a recorded failure or unresolved
resource; `2` for a refused argument vector, matching argparse's own usage-error status. The
process's stdout is not a status channel (the bridge reads the journal), so the JSON line is for the
scheduler log. That line is written to both stdout and stderr: the supervisor's log is the one place
a refusal survives, and a refusal that reached only one of the two streams once left a 0-byte
`scheduler.log` and an exit that read as a silent hang. `--help` stays an ordinary exit 0 and prints
through stdout; it is not a refusal.
"""

import argparse
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from peer_swarm import plan as plan_module  # noqa: E402
from peer_swarm import adapters as adapters_module  # noqa: E402
from peer_swarm import config as evaluator_config  # noqa: E402
from peer_swarm import evaluator as evaluator_module  # noqa: E402
from peer_swarm.errors import Refusal  # noqa: E402
from peer_swarm.native import NativeClient  # noqa: E402
from peer_swarm.provision import GitProvisioner  # noqa: E402
from peer_swarm.scheduler import Scheduler  # noqa: E402
from peer_swarm.supervisor import TerminalSupervisor  # noqa: E402

USAGE_ENV = {
    "binding": "PEER_TRIAL_USAGE_BINDING",
    "bindingSha256": "PEER_TRIAL_USAGE_BINDING_SHA256",
    "runtimeId": "PEER_TRIAL_RUNTIME_ID",
    "provider": "PEER_TRIAL_USAGE_PROVIDER",
}

# The optional evaluator handle. Both names are needed; without them a trial that declares an
# evaluator runs with `evaluation` absent and a recorded gap, never with a fabricated score.
EVALUATOR_ENV = {
    "root": "PEER_TRIAL_EVALUATOR_ROOT",
    "config": "PEER_TRIAL_EVALUATOR_CONFIG",
}


class UsageRefusal(Exception):
    """A refused argument vector; carries the parser's message instead of a bare `SystemExit`."""

    def __init__(self, message):
        super().__init__(message)
        self.message = message


class UsageParser(argparse.ArgumentParser):
    """Turn a usage error into a refusal the caller can report.

    Why not argparse's own `exit(2)`: it writes plain text to stderr and leaves stdout empty, so a
    supervised scheduler would end with an unclassified message and no JSON line — the same kind of
    silent exit this entry exists to prevent. `--help`/`--version` still call `exit(0)` and pass
    through, because those are not errors.
    """

    def error(self, message):
        raise UsageRefusal(message)


# The usage refusal crosses a process boundary into `peerStatus`, so its structured half is a fixed
# vocabulary; the parser's own message can quote the argument vector (and therefore an argument
# value) and stays in the local scheduler log only.
USAGE_REASONS = (
    ("the following arguments are required", "missing_required"),
    ("unrecognized arguments", "unexpected_argument"),
    ("invalid ", "invalid_value"),
)


def usage_reason(message):
    for marker, reason in USAGE_REASONS:
        if marker in message:
            return reason
    return "usage_error"


def input_failure_reason(error):
    """One safe enum for an unreadable input; the OS message itself stays in the local log."""
    if isinstance(error, FileNotFoundError):
        return "not_found"
    if isinstance(error, PermissionError):
        return "permission_denied"
    return "unreadable"


def read_document(path, *, field):
    """Read one JSON input document, refusing only its expected parse failures.

    Malformed JSON and invalid UTF-8 are the input's fault, so they are refusals with a code. A
    programming error here must keep crashing: swallowing it would report a broken Runner as bad
    input and hide the defect.
    """
    try:
        return json.loads(Path(path).read_bytes().decode("utf-8"))
    except UnicodeDecodeError:
        raise Refusal("peer_plan_invalid", field=field, reason="not_utf8") from None
    except json.JSONDecodeError:
        raise Refusal("peer_plan_invalid", field=field, reason="not_json") from None


def parse(argv=None):
    parser = UsageParser(description=__doc__, prog="peer_runner.py")
    parser.add_argument("--launch-id", required=True)
    parser.add_argument("--plan", required=True)
    parser.add_argument("--state-dir", required=True)
    parser.add_argument("--control-plane-url", required=True)
    parser.add_argument("--bearer-file", required=True)
    parser.add_argument("--archive-dir", default=None)
    parser.add_argument("--poll-seconds", type=float, default=5.0)
    parser.add_argument("--capture-timeout", type=float, default=60.0)
    return parser.parse_args(argv)


def usage_config():
    config = {key: os.environ.get(name) for key, name in USAGE_ENV.items()}
    return {key: value for key, value in config.items() if value}


def evaluator_for(plan, *, environ=None):
    """The trusted evaluator handle a deployment configured, or `None`.

    A declared evaluator with no root/config is not an error before the trial starts: the plan is
    still runnable, and the missing observation is reported as a gap. A config that does not hash to
    the plan's pinned `configSha256`, or names an adapter this build lacks, is refused by name —
    scoring with a different rule than the plan declared would be a different trial.
    """
    declared = plan.get("evaluator")
    if not declared:
        return None
    environ = os.environ if environ is None else environ
    root = environ.get(EVALUATOR_ENV["root"])
    config_path = environ.get(EVALUATOR_ENV["config"])
    if not root or not config_path:
        return None
    document = read_document(config_path, field="evaluator.config")
    config = evaluator_config.validate(document)
    pinned = evaluator_config.config_hash(config)
    if pinned != declared.get("configSha256"):
        raise Refusal("peer_plan_invalid", field="evaluator.configSha256",
                      reason="config_changed", computed=pinned)
    adapter = adapters_module.for_evaluator(declared, config["adapterConfig"])
    return evaluator_module.Evaluator(root, config=config, adapter=adapter)


def archive_dir(argument):
    value = argument or os.environ.get("PEER_TRIAL_ARCHIVE_DIR")
    if not value:
        raise Refusal("peer_archive_unconfigured", reason="archive_root_not_configured",
                      detail="pass --archive-dir or pin PEER_TRIAL_ARCHIVE_DIR in the "
                             "scheduler policy; the frozen bridge argv carries no archive path")
    return value


def report(payload):
    """Write one JSON line to stdout and to stderr.

    Both streams are the supervisor's log, but not always the same descriptor: stdout is the bridge's
    structured channel, and stderr is what a host that only captures stderr still keeps. Printing the
    refusal once, to stdout, is how a fatal rejection used to leave nothing to read.
    """
    line = json.dumps(payload, sort_keys=True)
    print(line, flush=True)
    print(line, file=sys.stderr, flush=True)


def main(argv=None):
    try:
        args = parse(argv)
    except UsageRefusal as refusal:
        # A refused argv is still a refusal the bridge must be able to read, so it takes the same
        # structured line; only the exit status differs (2, as argparse would have used). `reason`
        # is an enum and `diagnostic` carries the parser's message: the log keeps the raw text, and
        # the bridge projects only the enumerated half, so an argument value never reaches
        # `peerStatus`.
        report({"ok": False, "error": "peer_argv_invalid",
                "details": {"reason": usage_reason(refusal.message)},
                "diagnostic": refusal.message[:500]})
        return 2
    try:
        document = read_document(args.plan, field="planFile")
        plan = plan_module.validate(document, require_future_deadline=False)
        cli = plan["runtime"]["cli"]
        native = NativeClient(cli)
        state_dir = Path(args.state_dir)
        scheduler = Scheduler(
            plan_path=args.plan, state_dir=state_dir, launch_id=args.launch_id,
            control_plane_url=args.control_plane_url, bearer_file=args.bearer_file,
            archive_dir=archive_dir(args.archive_dir), native=native,
            supervisor=TerminalSupervisor(native, state_dir=state_dir),
            provisioner=GitProvisioner(plan["baseline"]["repo"], state_dir.parent),
            evaluator=evaluator_for(plan),
            usage_config=usage_config(), poll_seconds=args.poll_seconds,
            capture_timeout=args.capture_timeout)
        result = scheduler.run()
    except Refusal as refusal:
        report(refusal.as_dict())
        return 1
    except OSError as error:
        # The plan, state directory or an input document was unreadable. That is a refusal before
        # any effect, not a scheduler crash; the bridge reads the journal, which stayed empty. The
        # structured half is one safe enum; the OS message (which names a host path) stays local.
        report({"ok": False, "error": "peer_input_unreadable",
                "details": {"reason": input_failure_reason(error)},
                "diagnostic": str(error)[:500]})
        return 1
    report(result)
    return 0 if result.get("state") == "archived" else 1


if __name__ == "__main__":
    raise SystemExit(main())
