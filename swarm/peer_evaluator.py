#!/usr/bin/env python3
"""The Worker-facing evaluator entry (`orchestration.peer.v1`, issue #170).

A Peer Worker submits its candidate from inside its own worktree:

```text
peer_evaluator.py submit --request-id r1 --file src/kernel.py
peer_evaluator.py status
peer_evaluator.py result --submission sub-<24 hex>
```

The trial, Run, member and evaluator store are **not** arguments a Worker chooses: the Run owner
writes them into one binding document inside the member's own worktree Git directory before the
Worker starts (`peer_swarm.worker.write_binding`), and this entry reads that binding. Explicit
`--trial/--run/--member` (plus `--root/--config`) are accepted for an operator or a test, and may
only agree with a binding — a disagreement is refused. `--binding` and `--worktree` override *where*
the binding is read from, never who the caller is.

Only the member-scoped verbs exist here (`submit`, `status`, `result`). `cutoff`, `drain`,
`select`, `freeze_selection`, `record_hidden` and `archive_summary` stay in the trusted controller;
making them reachable from a Worker terminal would let a Worker extend its own time or read hidden
material.

Output is one JSON line, projected from an allowlist of public protocol fields (see
`peer_swarm/worker.py`): no harness output, no process evidence, no other member's row, no hidden
score. Exit status is `0` for an accepted answer, `1` for a refusal (the line carries its code), and
`2` for a refused argument vector. Not an isolation boundary: this runs with the Worker's own UID
(Tier 1 is cooperative), so it proves the protocol's answer, not filesystem separation.
"""

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from peer_swarm import worker as worker_module  # noqa: E402
from peer_swarm.errors import Refusal  # noqa: E402


class UsageRefusal(Exception):
    """A refused argument vector, reported as one JSON line instead of argparse's plain text."""


class UsageParser(argparse.ArgumentParser):
    def error(self, message):
        raise UsageRefusal(message)


def parse(argv=None):
    parser = UsageParser(description=__doc__, prog="peer_evaluator.py")
    verbs = parser.add_subparsers(dest="verb", required=True, parser_class=UsageParser)

    def common(sub):
        sub.add_argument("--binding", default=None,
                         help="binding document written by the Run owner")
        sub.add_argument("--worktree", default=None,
                         help="worktree whose Git directory holds the binding (default: cwd)")
        sub.add_argument("--trial", default=None)
        sub.add_argument("--run", default=None)
        sub.add_argument("--member", default=None)
        sub.add_argument("--root", default=None)
        sub.add_argument("--config", default=None)

    submit = verbs.add_parser("submit", help="admit a candidate for evaluation")
    common(submit)
    submit.add_argument("--request-id", required=True)
    submit.add_argument("--file", dest="files", action="append", required=True)
    submit.add_argument("--candidate-sha256", default=None)

    status = verbs.add_parser("status", help="this member's own submissions")
    common(status)

    result = verbs.add_parser("result", help="this member's public result")
    common(result)
    result.add_argument("--submission", required=True)
    return parser.parse_args(argv)


def report(payload):
    print(json.dumps(payload, sort_keys=True), flush=True)


def main(argv=None):
    try:
        args = parse(argv)
    except UsageRefusal as refusal:
        report({"ok": False, "error": "evaluator_argv_invalid",
                "details": {"reason": "usage_error", "diagnostic": str(refusal)[:500]}})
        return 2
    try:
        document = worker_module.identity(
            worktree=args.worktree or str(Path.cwd()), binding=args.binding,
            trial_id=args.trial, run_id=args.run, member_id=args.member)
        client = worker_module.client(document, root=args.root, config=args.config)
        identity = {"trial_id": document["trialId"], "run_id": document["runId"],
                    "member_id": document["memberId"]}
        if args.verb == "submit":
            payload = worker_module.submit(client, files=args.files,
                                           request_id=args.request_id,
                                           candidate_sha256=args.candidate_sha256, **identity)
        elif args.verb == "status":
            payload = worker_module.status(client, **identity)
        else:
            payload = worker_module.result(client, submission_id=args.submission, **identity)
    except Refusal as refusal:
        report(refusal.as_dict())
        return 1
    except OSError as error:
        # A missing worktree, binding or config file is a refusal, not a traceback; the OS message
        # (which names a host path) stays in the local diagnostic field only.
        report({"ok": False, "error": "evaluator_binding_unavailable",
                "details": {"reason": type(error).__name__}})
        return 1
    payload = dict(payload)
    payload["ok"] = True
    report(payload)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
