#!/usr/bin/env python3
"""One Peer Run's controller program, started by a native controller terminal.

It is the only process that holds the Run owner identity, so it is the only one allowed to create
the Run, dispatch Workers, stop/release them and retire the Run (M0 §3). It reads its assignment
file, which the scheduler wrote before creating the terminal, and never accepts an owner action
from the scheduler itself.

Exit status is not evidence: the slot log under `<stateDir>/slots/<slotId>/controller.jsonl` is.
"""

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from peer_swarm.controller import Controller  # noqa: E402
from peer_swarm.errors import Refusal  # noqa: E402
from peer_swarm.native import NativeClient  # noqa: E402


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--assignment", required=True)
    args = parser.parse_args(argv)
    try:
        assignment = json.loads(Path(args.assignment).read_bytes().decode("utf-8"))
        plan = json.loads(Path(assignment["planFile"]).read_bytes().decode("utf-8"))
        native = NativeClient(plan["runtime"]["cli"],
                              cwd=assignment.get("workingDir"))
        controller = Controller(args.assignment, native=native).load()
        result = controller.run()
    except Refusal as refusal:
        print(json.dumps(refusal.as_dict(), sort_keys=True))
        return 1
    except OSError as error:
        # A missing or unreadable assignment cannot become an owner action; say so and exit.
        print(json.dumps({"ok": False, "error": "peer_input_unreadable",
                          "details": {"detail": str(error)[:500]}}, sort_keys=True))
        return 1
    print(json.dumps(result, sort_keys=True))
    return 0 if result.get("phase") in ("released", "awaiting_release") else 1


if __name__ == "__main__":
    raise SystemExit(main())
