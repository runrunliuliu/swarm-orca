"""Opt-in output budget for the source checkout's targeted offline commands."""

import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import subprocess
import sys

ROOT = Path(__file__).resolve().parent
CHUNK = 64 * 1024
MAX_PAGE = 1024 * 1024
DEFAULT_BUDGET = 4096
RECEIPT_RESERVE = 512
SEPARATOR = b"\n[bytes omitted]\n"


class EvidenceError(Exception):
    pass


def _identity(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def _unchanged(log, path, identity):
    if (identity != _identity(os.fstat(log.fileno()))
            or identity != _identity(path.lstat())):
        raise EvidenceError("evidence_changed")


def _snapshot(log, path):
    info = os.fstat(log.fileno())
    if not stat.S_ISREG(info.st_mode):
        raise EvidenceError("evidence_not_regular")
    identity = _identity(info)
    log.seek(0)
    digest = hashlib.sha256()
    for chunk in iter(lambda: log.read(CHUNK), b""):
        digest.update(chunk)
    _unchanged(log, path, identity)
    return info.st_size, digest.hexdigest(), identity


def _read_range(path, expected, offset, limit):
    # Read under the current caller's filesystem permissions. No cached
    # descriptor or digest serves as authority for a later invocation.
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor, "rb") as log:
        size, digest, identity = _snapshot(log, path)
        if digest != expected:
            raise EvidenceError("evidence_changed")
        if offset > size:
            raise EvidenceError("range_outside_evidence")
        log.seek(offset)
        data = log.read(min(limit, size - offset))
        _unchanged(log, path, identity)
        return data


def _receipt(size, digest, status, selection, ranges, timeout):
    count = sum(end - start for start, end in ranges)
    return (json.dumps({
        "scope": "targeted",
        "selection": selection,
        "exitCode": status,
        "timedOut": timeout,
        "sha256": digest,
        "rawBytes": size,
        "evidenceBytes": size,
        "excerptBytes": count,
        "truncated": count < size,
        "ranges": ranges,
    }, separators=(",", ":")) + "\n").encode("ascii")


def _preview(log, path, budget, status, selection, timeout, out):
    size, digest, identity = _snapshot(log, path)
    ranges = [(0, size)] if size else []
    header = _receipt(size, digest, status, selection, ranges, timeout)
    if len(header) + size > budget:
        available = budget - RECEIPT_RESERVE - len(SEPARATOR)
        # Module names and leading diagnostics are usually at the beginning.
        # unittest puts exception messages and runner coverage at the end.
        head = available // (4 if status else 2)
        ranges = [(0, head), (size - (available - head), size)]
        header = _receipt(size, digest, status, selection, ranges, timeout)
    parts = []
    for start, end in ranges:
        log.seek(start)
        parts.append(log.read(end - start))
    _unchanged(log, path, identity)
    out.write(header + SEPARATOR.join(parts))


def _run(command, path, budget, selection, timeout, out):
    descriptor = os.open(path, os.O_RDWR | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "w+b") as log:
        with subprocess.Popen(command, cwd=ROOT, stdin=subprocess.DEVNULL,
                              stdout=log, stderr=subprocess.STDOUT,
                              start_new_session=True) as process:
            timed_out = False
            try:
                status = process.wait(timeout=timeout)
            except (subprocess.TimeoutExpired, KeyboardInterrupt) as error:
                # Both runners can have children. Stop their process group before
                # inspecting the partial log.
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                process.wait()
                timed_out = isinstance(error, subprocess.TimeoutExpired)
                status = 124 if timed_out else 130
        status = 128 - status if status < 0 else status
        try:
            if budget:
                _preview(log, path, budget, status, selection, timed_out, out)
            else:
                log.seek(0)
                shutil.copyfileobj(log, out)
        except (OSError, EvidenceError):
            print("harness_output: evidence_unavailable", file=sys.stderr)
            return status or 1
        return status


def _natural(value):
    number = int(value)
    if number < 0:
        raise argparse.ArgumentTypeError("expected a nonnegative integer")
    return number


def _absolute(value):
    path = Path(value)
    if not path.is_absolute():
        raise argparse.ArgumentTypeError("expected an absolute evidence path")
    return path


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="action", required=True)
    run = subparsers.add_parser("run", help="execute a targeted offline selection")
    selection = run.add_mutually_exclusive_group(required=True)
    selection.add_argument("--modules", nargs="+")
    selection.add_argument("--range")
    run.add_argument("--jobs", type=_natural)
    run.add_argument("--capability", choices=("ranges", "legacy"), default="ranges")
    run.add_argument("--budget-bytes", type=_natural, default=DEFAULT_BUDGET)
    run.add_argument("--log", type=_absolute)
    run.add_argument("--timeout-seconds", type=float)
    read = subparsers.add_parser("read", help="verify a log and emit a byte range")
    read.add_argument("--log", required=True, type=_absolute)
    read.add_argument("--sha256", required=True)
    read.add_argument("--offset", required=True, type=_natural)
    read.add_argument("--limit", required=True, type=_natural)
    args = parser.parse_args(argv)

    if args.action == "read":
        if not re.fullmatch(r"[0-9a-f]{64}", args.sha256):
            read.error("--sha256 must be a lowercase SHA256 digest")
        if not 1 <= args.limit <= MAX_PAGE:
            read.error(f"--limit must be between 1 and {MAX_PAGE}")
        try:
            sys.stdout.buffer.write(_read_range(args.log, args.sha256, args.offset, args.limit))
        except (OSError, EvidenceError) as error:
            reason = str(error) if isinstance(error, EvidenceError) else "evidence_unavailable"
            read.exit(1, f"harness_output: {reason}\n")
        return 0

    if args.modules and not all(re.fullmatch(r"\w+(?:\.\w+)*", name) for name in args.modules):
        run.error("--modules needs dotted module names")
    if args.jobs == 0:
        run.error("--jobs must be positive")
    if args.timeout_seconds is not None and (
        not math.isfinite(args.timeout_seconds) or args.timeout_seconds <= 0
    ):
        run.error("--timeout-seconds must be positive and finite")

    if args.modules:
        command = ["sh", "tests/run_offline.sh", "--modules", *args.modules]
        kind = "modules"
    else:
        command = ["sh", "tests/run_blast.sh", "--range", args.range]
        kind = "blast"
    if args.jobs is not None:
        command += ["--jobs", str(args.jobs)]
    if args.capability == "legacy":
        if args.log is not None or args.timeout_seconds is not None:
            run.error("legacy uses the original runner without capture or timeout")
        os.chdir(ROOT)
        os.execvp(command[0], command)

    if args.log is None:
        run.error("--log is required for ranges")
    if args.budget_bytes and not 768 <= args.budget_bytes <= MAX_PAGE:
        run.error(f"--budget-bytes must be 0 or between 768 and {MAX_PAGE}")
    try:
        return _run(command, args.log, args.budget_bytes, kind, args.timeout_seconds,
                    sys.stdout.buffer)
    except OSError:
        run.exit(1, "harness_output: could not create evidence or start runner\n")


if __name__ == "__main__":
    raise SystemExit(main())
