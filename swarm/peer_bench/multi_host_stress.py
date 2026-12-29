"""CLI for the multi-host stress scaffold (issue #667 / C4).

`validate` and `plan` are dry-run only; `report` aggregates already-collected
producer files into the Pareto metrics bundle. No subcommand starts a service.
"""

import argparse
import hashlib
import json
import sys
from pathlib import Path

from peer_swarm.errors import Refusal

from . import multi_host, multi_host_metrics


def _sha256_file(path):
    digestor = hashlib.sha256()
    with open(path, "rb") as stream:
        for chunk in iter(lambda: stream.read(1 << 20), b""):
            digestor.update(chunk)
    return digestor.hexdigest()


def _parser():
    parser = argparse.ArgumentParser(prog="peer_bench.multi_host_stress")
    sub = parser.add_subparsers(dest="command", required=True)
    for name in ("validate", "plan"):
        command = sub.add_parser(name)
        command.add_argument("--config", required=True)
        command.add_argument("--run-dir", default=None)
        command.add_argument("--bench-dir", default=None)
        if name == "plan":
            command.add_argument("--out", required=True)
    report = sub.add_parser("report")
    report.add_argument("--config", required=True)
    report.add_argument("--input", required=True)
    report.add_argument("--out", required=True)
    return parser


def main(argv=None):
    args = _parser().parse_args(argv)
    try:
        if args.command == "validate":
            document = multi_host.load_config(args.config)
            summary = {"ok": True, "stage": document["stage"],
                       "trialId": document["trialId"],
                       "load": document["load"]["concurrency"]}
            if args.run_dir and args.bench_dir:
                resolved = multi_host.resolve_config(
                    document, run_dir=args.run_dir, bench_dir=args.bench_dir)
                summary["nodes"] = len(resolved["nodes"])
            print(json.dumps(summary, sort_keys=True))
            return 0
        if args.command == "plan":
            if not args.run_dir or not args.bench_dir:
                raise Refusal("peer_multi_host_plan_usage",
                              missing=["--run-dir", "--bench-dir"])
            result = multi_host.write_plan_outputs(
                args.config, args.out, run_dir=args.run_dir,
                bench_dir=args.bench_dir)
            print(json.dumps({"ok": True, **result}, sort_keys=True))
            return 0
        config = multi_host.load_config(args.config)
        report = multi_host_metrics.report_from_input(
            args.input, config_sha256=_sha256_file(args.config),
            expected_trial_id=config["trialId"],
            expected_stage=config["stage"])
        result = multi_host_metrics.write_report_bundle(args.out, report)
        print(json.dumps({"ok": True, **result}, sort_keys=True))
        return 0
    except Refusal as refusal:
        print(json.dumps(refusal.as_dict(), sort_keys=True))
        return 2


if __name__ == "__main__":
    sys.exit(main())
