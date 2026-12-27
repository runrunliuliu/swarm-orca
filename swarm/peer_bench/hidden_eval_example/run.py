#!/usr/bin/env python3
"""Example hidden_eval harness for the commonmark-gfm bench target.

Contract (see peer_bench/replay.py): argv is `run.py <workdir>` where <workdir>
is a `git archive` extraction of one frozen `newMainSha`. This harness loads the
case set that lives *next to it* (never inside the evaluated tree), imports the
candidate's `mdparse` package from the extracted workdir via `sys.path`, renders
each case, and prints exactly one JSON result object on stdout:

    {"passed": <int>, "total": <int>, "score": <float 0..1>}

Standard library only. It resolves the candidate by path, never through
PYTHONPATH — `runner.sanitize_environment` strips that variable on purpose.
"""

import json
import sys
from pathlib import Path


def main(argv):
    if len(argv) != 2:
        print(json.dumps({"passed": 0, "total": 0, "error": "usage"}))
        return 2
    workdir = Path(argv[1]).resolve()
    cases_path = Path(__file__).resolve().parent / "cases.json"
    cases = json.loads(cases_path.read_text(encoding="utf-8"))

    sys.path.insert(0, str(workdir))
    try:
        import mdparse  # noqa: PLC0415 - candidate code, resolved by path
    except Exception as error:  # candidate import failure is a scored zero
        print(json.dumps({"passed": 0, "total": len(cases),
                          "error": "import_failed: " + type(error).__name__}))
        return 0

    passed = 0
    for case in cases:
        try:
            if mdparse.render(case["input"]) == case["expected"]:
                passed += 1
        except Exception:
            pass
    total = len(cases)
    print(json.dumps({"passed": passed, "total": total,
                      "score": round(passed / total, 6) if total else 0.0}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
