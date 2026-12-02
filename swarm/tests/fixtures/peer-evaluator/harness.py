#!/usr/bin/env python3
"""Synthetic evaluator harness used by the offline tests. It is not a benchmark.

The evaluator protocol tests need a real child process with deterministic behaviour, so this
script plays the role a deployment's private benchmark wrapper plays: it reads the reconstructed
repo, writes a metrics document into the output directory, and exits. Nothing here measures
hardware or reads a real dataset.

Behaviours (``--behavior``):
  throughput   count ``work`` occurrences, report iterations/seconds
  digest       report the sha256 of ``src/kernel.py`` (proves which bytes were executed)
  invalid      harness-reported invalid candidate
  crash        non-zero exit with no metrics
  sleep        exceed the evaluator wall clock
  env          report inherited credential-shaped names and whether fd 3 was open
  missing      exit 0 without writing metrics
  unparsable   write non-JSON metrics
  inf          report an infinite iteration count
"""

import argparse
import hashlib
import json
import os
import sys
import time


def write(output, value):
    with open(os.path.join(output, "metrics.json"), "w", encoding="utf-8") as stream:
        json.dump(value, stream)


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--behavior", default="throughput")
    args = parser.parse_args(argv)
    kernel = os.path.join(args.repo, "src", "kernel.py")
    text = open(kernel, encoding="utf-8").read()

    if args.behavior == "throughput":
        write(args.output, {"success": True, "iterations": text.count("work"), "seconds": 1.0})
    elif args.behavior == "digest":
        write(args.output, {"success": True, "iterations": 1, "seconds": 1.0,
                            "fileSha256": hashlib.sha256(text.encode()).hexdigest()})
    elif args.behavior == "invalid":
        write(args.output, {"success": False, "reason": "synthetic-invalid"})
    elif args.behavior == "crash":
        return 3
    elif args.behavior == "sleep":
        time.sleep(30)
        write(args.output, {"success": True, "iterations": 1, "seconds": 1.0})
    elif args.behavior == "env":
        leaked = sorted(name for name in os.environ
                        if any(marker in name.upper() for marker in
                               ("ORCA", "SWARM", "AWS", "OPENAI", "TOKEN", "SECRET", "HIDDEN")))
        try:
            os.fstat(3)
            fd3 = True
        except OSError:
            fd3 = False
        write(args.output, {"success": True, "iterations": 1, "seconds": 1.0,
                            "leaked": leaked, "fd3Open": fd3})
    elif args.behavior == "missing":
        pass
    elif args.behavior == "unparsable":
        with open(os.path.join(args.output, "metrics.json"), "w", encoding="utf-8") as stream:
            stream.write("{not json")
    elif args.behavior == "inf":
        write(args.output, {"success": True, "iterations": float("inf"), "seconds": 1.0})
    else:
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
