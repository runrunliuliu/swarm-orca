"""Pre-release usage capture: provisional by construction, unknown when no source is configured.

M0 §7.2 froze the only documented pre-release window (`worker-usage-preserve`): a settled Dispatch,
an owned and not-yet-released terminal resource, a matching binding, and the configured provider
(today `trae`). The Runner calls that helper **before** release and never writes a second snapshot
over the first.

Two rules are enforced here rather than in prose:

* the receipt is always `final: false` — a pre-stop snapshot is not the final usage, and the Runner
  documents that its own number may stop changing before the provider does;
* a provider the helper cannot read is `coverage: "unknown"`, never `0` and never inferred from
  bytes or logs.
"""

import json
import subprocess
import sys
from pathlib import Path

PRESERVE_SCRIPT = Path(__file__).resolve().parent.parent / "worker_usage_preserve.py"
SUPPORTED_PROVIDERS = ("trae",)
# Frozen M0 contract (`peer-long-horizon` README §4.1.1): the only coverage arms a usage summary may
# carry. Anything else is `unknown`, never a guessed token count.
USAGE_COVERAGE = ("exact", "partial", "unknown")


def coverage_or_unknown(value):
    return value if value in USAGE_COVERAGE else "unknown"


def configured(config):
    """The deployment has to name a binding; nothing here guesses a provider or a session."""
    return bool(config and config.get("binding") and config.get("bindingSha256")
                and config.get("runtimeId"))


def capture_pre_release(*, run_id, dispatch_id, output_path, config, preserve=None,
                        timeout=60.0):
    """Return `{final, coverage, receipt, gaps}`; never raises for a provider-side failure."""
    if not configured(config):
        return {"final": False, "coverage": "unknown", "state": "unavailable",
                "receipt": None, "gaps": ["usage_source_unavailable"]}
    provider = config.get("provider")
    if provider not in SUPPORTED_PROVIDERS:
        # Naming an unsupported provider is a coverage gap, not a token count.
        return {"final": False, "coverage": "unknown", "state": "unavailable",
                "receipt": None, "gaps": ["usage_provider_not_covered"],
                "provider": provider}
    output = Path(output_path)
    preserve = preserve or _run_preserve
    result, error = preserve(config, run_id, dispatch_id, output, timeout)
    if error is not None:
        return {"final": False, "coverage": "unknown", "state": "failed",
                "receipt": None, "gaps": ["usage_capture_failed"], "error": error}
    return {"final": False, "coverage": coverage_or_unknown(result.get("coverage", "unknown")),
            "state": result.get("state", "preserved_partial"),
            "receipt": result.get("receipt"), "gaps": list(result.get("gaps") or []),
            "observedAt": result.get("observedAt")}


def _run_preserve(config, run_id, dispatch_id, output, timeout):
    argv = [sys.executable, str(PRESERVE_SCRIPT),
            "--cli", str(config.get("cli") or "orca"),
            "--runtime-id", str(config["runtimeId"]),
            "--run", str(run_id), "--dispatch", str(dispatch_id),
            "--binding", str(config["binding"]),
            "--binding-sha256", str(config["bindingSha256"]),
            "--output", str(output)]
    try:
        completed = subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                   stderr=subprocess.PIPE, timeout=timeout, check=False)
    except subprocess.TimeoutExpired:
        return None, "timeout"
    except OSError as error:
        return None, "spawn_failed:" + str(error)
    if completed.returncode != 0:
        return None, (completed.stderr.decode("utf-8", "replace") or "nonzero_exit")[:1000]
    try:
        return json.loads(completed.stdout.decode("utf-8")), None
    except ValueError:
        return None, "unparsable_receipt"


def summary(members):
    """Trial-level usage block: unknown stays `null`, and no member sum is invented."""
    rows = {}
    unknown = []
    for member_id, receipt in members.items():
        if not receipt or receipt.get("coverage") == "unknown" or not receipt.get("receipt"):
            unknown.append(member_id)
            rows[member_id] = {"final": False, "coverage": "unknown",
                               "tokens": None, "receipt": None,
                               "gaps": list((receipt or {}).get("gaps") or [])}
            continue
        coverage = coverage_or_unknown(receipt.get("coverage"))
        rows[member_id] = {"final": False, "coverage": coverage,
                           "tokens": None, "receipt": receipt.get("receipt"),
                           "gaps": list(receipt.get("gaps") or [])}
    return {"final": False, "source": "worker_usage_preserve", "members": rows,
            "unknownMembers": sorted(unknown),
            "note": "pre-release snapshots; a missing counter is null, never 0"}
