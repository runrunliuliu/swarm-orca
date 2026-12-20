"""Replay the fixed output comparison in docs/measurement/harness-output.md."""

from io import BytesIO
import json
from pathlib import Path
import sys
import tempfile
import time

from auto_evolve_efficiency_verify import verify_impact
from harness_output import _read_range, _run

SHORT = b"fixture.short\tok\t0.0s\nmodules: 1/1   jobs: 1\nTARGETED OK\n"
LARGE = b"fixture.large\tok\t0.0s\n" + b"repeated detail\n" * 4096 + b"TARGETED OK\n"
FAILURE = (b"fixture.error\tFAILED\t0.0s\n"
           + b"repeated diagnostic\n" * 4096
           + b"AssertionError: end marker\nFAILED (1 module(s))\n")

CASES = {"short": (SHORT, 0), "large": (LARGE, 0), "failure": (FAILURE, 1)}
MINIMUM_REDUCTION = 0.50


def replay(path, data, status, budget, *, timeout=None):
    command = [sys.executable, "-B", "-c",
               "import sys, time; sys.stdout.buffer.write(%r); sys.stdout.flush(); "
               "time.sleep(%r); sys.exit(%r)" % (data, 30 if timeout else 0, status)]
    out = BytesIO()
    actual = _run(command, path, budget, "modules", timeout, out)
    return actual, out.getvalue()


def run_arm(root, budget):
    observations = {}
    tasks = []
    for name, (data, expected_exit) in CASES.items():
        path = root / f"{budget}-{name}.log"
        started = time.monotonic_ns()
        status, wire = replay(path, data, expected_exit, budget)
        if status != expected_exit or path.read_bytes() != data:
            raise ValueError(f"{name}: replay changed the exit or evidence")
        extra = b""
        omitted = 0
        if budget:
            receipt = json.loads(wire.split(b"\n", 1)[0])
            if receipt["exitCode"] != expected_exit or len(wire) > budget:
                raise ValueError(f"{name}: invalid budget or exit")
            omitted = len(data) - receipt["excerptBytes"]
            if name == "failure":
                if b"AssertionError: end marker" not in wire:
                    raise ValueError("failure: the final diagnostic was hidden")
                offset = receipt["ranges"][0][1]
                extra = _read_range(path, receipt["sha256"], offset, 256)
                if extra != data[offset:offset + 256]:
                    raise ValueError("failure: the requested evidence differs")
        elif wire != data:
            raise ValueError(f"{name}: disabled budget changed the output")
        calls = 1 + bool(extra)
        elapsed_ms = (time.monotonic_ns() - started) / 1_000_000
        observations[name] = {
            "rawBytes": len(data),
            "evidenceBytes": path.stat().st_size,
            "defaultBytes": len(wire),
            "additionalReadBytes": len(extra),
            "fullRecoveryBytes": len(wire) + omitted,
            "replayCalls": calls,
            "localMs": elapsed_ms,
            "sessionRecordedBytes": None,
            "modelInputBytes": None,
        }
        tasks.append({"taskKey": name,
                      "metrics": {"toolCalls": calls},
                      "metricBasis": {"toolCalls": "fixture replay"}})
    return observations, {"tasks": tasks, "basis": "estimated"}


def main():
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        before, before_tasks = run_arm(root, 0)
        after, after_tasks = run_arm(root, 1024)
    keys = ("rawBytes", "evidenceBytes", "defaultBytes", "additionalReadBytes",
            "fullRecoveryBytes", "replayCalls", "localMs")
    totals = {
        arm: {key: sum(task[key] for task in rows.values()) for key in keys}
        for arm, rows in (("before", before), ("after", after))
    }
    before_bytes = totals["before"]["defaultBytes"]
    after_bytes = totals["after"]["defaultBytes"] + totals["after"]["additionalReadBytes"]
    reduction = 1 - after_bytes / before_bytes
    impact = verify_impact(before_tasks, after_tasks)
    print(json.dumps({
        "before": before,
        "after": after,
        "totals": totals,
        "returnedBytesReduction": reduction,
        "minimumReduction": MINIMUM_REDUCTION,
        "fixtureThresholdMet": reduction >= MINIMUM_REDUCTION,
        "impact": impact,
    }, indent=2))
    return int(reduction < MINIMUM_REDUCTION)


if __name__ == "__main__":
    raise SystemExit(main())
