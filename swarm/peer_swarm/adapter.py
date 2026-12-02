"""The evaluator adapter interface: the only benchmark-aware part of the protocol.

The Runner core knows submission identity, immutable bytes, queueing, cutoff, isolation and
selection. An adapter supplies what is genuinely benchmark-specific:

* the editable surface expressed in **baseline** line ranges (plus allowed new files), which the
  core checks against the pinned scaffold;
* the harness argv, expanded from a small placeholder set and executed in the candidate sandbox;
* the scoring formula and its direction, plus the metric name recorded with each result.

`harnessCommand` is an argv list, never a shell string: an adapter is reviewed code plus a
reviewed config, not an arbitrary command a Worker can influence.
"""

import json
import math
import os
import re
import stat
from pathlib import Path

from coordinator_io import canonical, digest

from .errors import Refusal, refuse

PLACEHOLDERS = ("{repo}", "{output}", "{home}", "{temp}")
_PLACEHOLDER = re.compile(r"\{[^}]*\}")


def expand(argv, *, repo, output, home, temp):
    """Substitute the fixed placeholder set; unknown placeholders are a config error."""
    if not isinstance(argv, list) or not argv:
        refuse("evaluator_adapter_config_invalid", field="harnessCommand")
    values = {"{repo}": str(repo), "{output}": str(output),
              "{home}": str(home), "{temp}": str(temp)}
    expanded = []
    for item in argv:
        if not isinstance(item, str) or not item or "\x00" in item:
            refuse("evaluator_adapter_config_invalid", field="harnessCommand")
        for name in _PLACEHOLDER.findall(item):
            if name not in PLACEHOLDERS:
                refuse("evaluator_adapter_config_invalid", field="harnessCommand",
                       placeholder=name)
        for name, value in values.items():
            item = item.replace(name, value)
        expanded.append(item)
    return expanded


def read_metrics(output_dir, name="metrics.json", *, limit=65536):
    """Read the harness result document from the sandbox output directory, safely.

    The candidate controls the output directory, so the path may be a FIFO or another special file
    by the time the trusted process reads it. `O_NONBLOCK` keeps the open from blocking, and the
    regular-file check runs before any read, so a candidate cannot wedge the evaluator in `read`.
    """
    if not isinstance(name, str) or "/" in name or name.startswith("."):
        refuse("evaluator_adapter_config_invalid", field="metricsFile")
    target = Path(output_dir) / name
    try:
        fd = os.open(target, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None, "metrics_missing"
    except OSError:
        return None, "metrics_unreadable"
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            return None, "metrics_not_regular"
        if info.st_size > limit:
            return None, "metrics_too_large"
        chunks, remaining = [], info.st_size
        while remaining:
            chunk = os.read(fd, min(remaining, 1 << 16))
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        raw = b"".join(chunks)
    except OSError:
        return None, "metrics_unreadable"
    finally:
        os.close(fd)
    if len(raw) > limit:
        return None, "metrics_too_large"
    try:
        value = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None, "metrics_unparsable"
    if not isinstance(value, dict):
        return None, "metrics_not_object"
    return value, None


class Adapter:
    """Base contract; a concrete adapter fills in the benchmark-specific pieces."""

    name = ""
    version = 0
    direction = "minimize"
    metric = ""

    def validate(self, value):
        """Validate `adapterConfig`; return a normalized copy or raise `Refusal`."""
        if not isinstance(value, dict):
            refuse("evaluator_adapter_config_invalid", reason="object_required")
        return value

    def edit_surface(self, manifest):
        """Map the pinned baseline manifest to allowed baseline coordinates."""
        raise NotImplementedError("adapter.edit_surface")

    def command(self, *, repo, output, home, temp):
        raise NotImplementedError("adapter.command")

    def environment(self):
        """Literal, non-secret environment additions declared by the reviewed config."""
        return {}

    def parse(self, *, process, output_dir):
        """Return `{success, score, metric, reason, details}` or `{error}` for unreadable output."""
        raise NotImplementedError("adapter.parse")

    def classify(self, *, process, output_dir):
        """Turn process evidence into a protocol outcome; `JsonMetricsAdapter` implements it."""
        raise NotImplementedError("adapter.classify")

    def config_hash(self, value):
        return digest(canonical(self.validate(value)))

    def describe(self):
        return {"name": self.name, "version": self.version,
                "direction": self.direction, "metric": self.metric}


class JsonMetricsAdapter(Adapter):
    """Shared implementation for adapters whose harness writes a JSON metrics document."""

    metrics_file = "metrics.json"

    def parse(self, *, process, output_dir):
        metrics, error = read_metrics(output_dir, self.metrics_file)
        if metrics is None:
            return {"error": error}
        return {"metrics": metrics}

    def score(self, metrics):
        """Adapter-owned formula; returns `(score, reason)` and must not read Worker claims."""
        raise NotImplementedError("adapter.score")

    def classify(self, *, process, output_dir):
        """Turn process evidence plus the adapter's metrics into a protocol outcome."""
        if process["timedOut"]:
            return {"outcome": "timeout", "reason": "harness_timeout", "score": None}
        parsed = self.parse(process=process, output_dir=output_dir)
        if "error" in parsed:
            return {"outcome": "error", "reason": parsed["error"], "score": None}
        metrics = parsed["metrics"]
        if metrics.get("success") is not True:
            reason = metrics.get("reason")
            if not isinstance(reason, str) or not reason:
                reason = "harness_reported_invalid"
            return {"outcome": "invalid", "reason": reason, "score": None,
                    "details": {"reported": _safe_scalar(metrics.get("reason"))}}
        if process["exitCode"] != 0:
            return {"outcome": "error", "reason": "harness_exit_nonzero", "score": None}
        try:
            score, reason = self.score(metrics)
        except Refusal:
            raise
        except (ArithmeticError, TypeError, ValueError):
            return {"outcome": "error", "reason": "score_formula_failed", "score": None}
        if score is None:
            return {"outcome": "error", "reason": reason or "score_not_finite", "score": None}
        if not math.isfinite(score):
            return {"outcome": "error", "reason": "score_not_finite", "score": None}
        return {"outcome": "valid", "reason": None, "score": float(score),
                "details": {"metric": self.metric}}


def _safe_scalar(value):
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value
    return None
