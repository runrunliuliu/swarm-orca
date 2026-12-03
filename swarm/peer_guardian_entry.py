#!/usr/bin/env python3
"""Entry for the optional user-systemd cutoff timer (`systemd-run --user --on-active ...`).

It only appends the `cutoff` intent a live controller already knows how to execute; it never stops
a process, releases a Dispatch, revokes a Board member or retires a Run. When the controller is
gone, this writes the intent and nothing consumes it: the trial is then owed to the audited operator
path, which is exactly what M0 §6.3 says a timer may not replace.
"""

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from peer_swarm import guardian  # noqa: E402
from peer_swarm.errors import Refusal  # noqa: E402


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--notify", required=True)
    parser.add_argument("--reason", default="trial_deadline")
    args = parser.parse_args(argv)
    try:
        record = guardian.notify(args.notify, reason=args.reason)
    except Refusal as refusal:
        print(json.dumps(refusal.as_dict(), sort_keys=True))
        return 1
    print(json.dumps(record, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
