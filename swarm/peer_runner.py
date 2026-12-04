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
resource. The process's stdout is not a status channel (the bridge reads the journal), so the JSON
line is for the scheduler log.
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


def parse(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--launch-id", required=True)
    parser.add_argument("--plan", required=True)
    parser.add_argument("--state-dir", required=True)
    parser.add_argument("--control-plane-url", required=True)
    parser.add_argument("--bearer-file", required=True)
    parser.add_argument("--archive-dir", default=None)
    parser.add_argument("--poll-seconds", type=float, default=5.0)
    parser.add_argument("--capture-timeout", type=float, default=60.0)
    # The first launch into a fresh working directory has to wait for Orca to index the worktrees
    # this process creates with `git worktree add`; measured 40-200 s on a real host (issue #173).
    parser.add_argument("--worktree-ready-timeout", type=float, default=300.0)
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
    document = json.loads(Path(config_path).read_bytes().decode("utf-8"))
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
        raise Refusal("peer_archive_unconfigured",
                      detail="pass --archive-dir or pin PEER_TRIAL_ARCHIVE_DIR in the "
                             "scheduler policy; the frozen bridge argv carries no archive path")
    return value


def main(argv=None):
    args = parse(argv)
    try:
        document = json.loads(Path(args.plan).read_bytes().decode("utf-8"))
        plan = plan_module.validate(document, require_future_deadline=False)
        cli = plan["runtime"]["cli"]
        native = NativeClient(cli)
        state_dir = Path(args.state_dir)
        provisioner = GitProvisioner(
            plan["baseline"]["repo"], state_dir.parent, ready=native.worktree_identity,
            ready_timeout=args.worktree_ready_timeout)
        scheduler = Scheduler(
            plan_path=args.plan, state_dir=state_dir, launch_id=args.launch_id,
            control_plane_url=args.control_plane_url, bearer_file=args.bearer_file,
            archive_dir=archive_dir(args.archive_dir), native=native,
            supervisor=TerminalSupervisor(native, state_dir=state_dir),
            provisioner=provisioner,
            evaluator=evaluator_for(plan),
            usage_config=usage_config(), poll_seconds=args.poll_seconds,
            capture_timeout=args.capture_timeout,
            # Provisioning owns the readiness budget; the outer bound is that budget plus the same
            # allowance every other bounded step gets for its own git/subprocess work.
            provision_timeout=args.capture_timeout + args.worktree_ready_timeout)
        result = scheduler.run()
    except Refusal as refusal:
        print(json.dumps(refusal.as_dict(), sort_keys=True))
        return 1
    except OSError as error:
        # The plan, state directory or an input document was unreadable. That is a refusal before
        # any effect, not a scheduler crash; the bridge reads the journal, which stayed empty.
        print(json.dumps({"ok": False, "error": "peer_input_unreadable",
                          "details": {"detail": str(error)[:500]}}, sort_keys=True))
        return 1
    print(json.dumps(result, sort_keys=True))
    return 0 if result.get("state") == "archived" else 1


if __name__ == "__main__":
    raise SystemExit(main())
