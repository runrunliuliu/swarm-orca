#!/usr/bin/env python3
"""The supervised Peer trial scheduler entry (`orchestration.peer.v1` starts this process).

The bridge hands it exactly the frozen argument set — launch id, plan file, state directory,
control-plane URL and bearer file path — and this module resolves the rest from the pinned plan and
the deployment policy, never from a default:

* `runtime.cli` names the version-matched `orca` executable used for native calls;
* the archive root comes from the versioned handoff (`--archive-root` plus `launch-manifest.v2.json`
  written by the bridge, #168). The old spelling `--archive-dir`, or `PEER_TRIAL_ARCHIVE_DIR` when
  nothing else is present, is still accepted for a scheduler started by the frozen `peer-trial-v1`
  argv; every disagreement between those sources is refused instead of silently preferred, because
  the archive root is evidence about what was approved, not a convenience default;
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
    # `--archive-root` is the versioned handoff (#168); `--archive-dir` is the older spelling the
    # frozen argv never carried. Both are read, and a disagreement is a refusal.
    parser.add_argument("--archive-root", default=None)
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
    document = json.loads(Path(config_path).read_bytes().decode("utf-8"))
    config = evaluator_config.validate(document)
    pinned = evaluator_config.config_hash(config)
    if pinned != declared.get("configSha256"):
        raise Refusal("peer_plan_invalid", field="evaluator.configSha256",
                      reason="config_changed", computed=pinned)
    adapter = adapters_module.for_evaluator(declared, config["adapterConfig"])
    return evaluator_module.Evaluator(root, config=config, adapter=adapter)


LAUNCH_MANIFEST_FILE = "launch-manifest.v2.json"
LAUNCH_MANIFEST_VERSION = 2
ARCHIVE_ROOT_FLAG = "--archive-root"


def _resolve_existing(path, *, what):
    resolved = Path(path).resolve()
    if not resolved.is_dir():
        raise Refusal("peer_archive_unconfigured", detail="%s is not a directory" % what,
                      path=str(resolved))
    return resolved


def archive_root(argument, *, state_dir, launch_id, plan, legacy_argument=None, environ=None):
    """The approved archive root, or a refusal naming every source that disagreed.

    Four sources can name it, and only two combinations are legal:

    * the versioned handoff — `--archive-root` plus the manifest the bridge wrote — where the
      manifest must name this launch, this working directory and this plan hash;
    * the legacy path — neither of those present — where the old `--archive-dir` or
      `PEER_TRIAL_ARCHIVE_DIR` is all there is.

    A partial handoff (`--archive-root` without a manifest), a manifest that disagrees with the
    plan, or an environment variable that names a different directory is refused by name: choosing
    one of them would let the environment replace an approved evidence location.
    """
    environ = os.environ if environ is None else environ
    state = Path(state_dir)
    manifest_path = state / LAUNCH_MANIFEST_FILE
    manifest = None
    if manifest_path.exists():
        try:
            manifest = json.loads(manifest_path.read_bytes().decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            raise Refusal("peer_archive_manifest_invalid", path=str(manifest_path),
                          reason="not_json")
        if not isinstance(manifest, dict) or manifest.get("schemaVersion") != LAUNCH_MANIFEST_VERSION:
            raise Refusal("peer_archive_manifest_invalid", path=str(manifest_path),
                          reason="unsupported_manifest_version")
        if manifest.get("launchId") != launch_id:
            raise Refusal("peer_archive_manifest_invalid", path=str(manifest_path),
                          reason="launch_id_mismatch",
                          expected=launch_id, recorded=manifest.get("launchId"))
        expected_working = str(state.resolve().parent)
        recorded_working = str(Path(str(manifest.get("workingDir", ""))).resolve())
        if recorded_working != expected_working:
            raise Refusal("peer_archive_manifest_invalid", path=str(manifest_path),
                          reason="working_dir_mismatch",
                          expected=expected_working, recorded=recorded_working)
        recorded_plan = manifest.get("planSha256")
        computed_plan = plan_module.plan_hash(plan)
        if recorded_plan != computed_plan:
            raise Refusal("peer_archive_manifest_invalid", path=str(manifest_path),
                          reason="plan_hash_mismatch",
                          expected=computed_plan, recorded=recorded_plan)

    candidates = []
    if argument:
        candidates.append((ARCHIVE_ROOT_FLAG, argument))
    if legacy_argument:
        candidates.append(("--archive-dir", legacy_argument))
    if manifest is not None:
        root = manifest.get("archiveRoot")
        if not isinstance(root, str) or not root:
            raise Refusal("peer_archive_manifest_invalid", path=str(manifest_path),
                          reason="archive_root_missing")
        candidates.append((LAUNCH_MANIFEST_FILE, root))
    env_value = environ.get("PEER_TRIAL_ARCHIVE_DIR")
    if env_value:
        candidates.append(("PEER_TRIAL_ARCHIVE_DIR", env_value))

    if argument and manifest is None:
        raise Refusal("peer_archive_manifest_missing",
                      detail="--archive-root was passed without %s; a versioned handoff needs "
                             "both, and the environment may not stand in for the missing half"
                             % LAUNCH_MANIFEST_FILE)
    if not candidates:
        raise Refusal("peer_archive_unconfigured",
                      detail="no %s manifest, no %s and no PEER_TRIAL_ARCHIVE_DIR: the archive "
                             "root of this trial is unknown" % (LAUNCH_MANIFEST_FILE,
                                                                ARCHIVE_ROOT_FLAG))
    resolved = [(name, _resolve_existing(value, what=name)) for name, value in candidates]
    first_name, first = resolved[0]
    for name, value in resolved[1:]:
        if value != first:
            raise Refusal("peer_archive_mismatch",
                          detail="sources name different archive roots",
                          sources=[name for name, _ in resolved],
                          resolved={name: str(path) for name, path in resolved})
    handoff = None
    if manifest is not None:
        handoff = {
            "schemaVersion": LAUNCH_MANIFEST_VERSION,
            "launchId": launch_id,
            "planSha256": computed_plan,
            "archiveRoot": str(first),
            "source": LAUNCH_MANIFEST_FILE,
        }
    return str(first), handoff


def main(argv=None):
    args = parse(argv)
    try:
        document = json.loads(Path(args.plan).read_bytes().decode("utf-8"))
        plan = plan_module.validate(document, require_future_deadline=False)
        cli = plan["runtime"]["cli"]
        native = NativeClient(cli)
        state_dir = Path(args.state_dir)
        root, handoff = archive_root(
            args.archive_root, state_dir=state_dir, launch_id=args.launch_id, plan=plan,
            legacy_argument=args.archive_dir)
        scheduler = Scheduler(
            plan_path=args.plan, state_dir=state_dir, launch_id=args.launch_id,
            control_plane_url=args.control_plane_url, bearer_file=args.bearer_file,
            archive_dir=root, archive_handoff=handoff, native=native,
            supervisor=TerminalSupervisor(native, state_dir=state_dir),
            provisioner=GitProvisioner(plan["baseline"]["repo"], state_dir.parent),
            evaluator=evaluator_for(plan),
            usage_config=usage_config(), poll_seconds=args.poll_seconds,
            capture_timeout=args.capture_timeout)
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
