"""MLS-Bench adapter: the first public, reusable benchmark adapter.

MLS-Bench tasks are optimized by editing one allowed region of a baseline file and re-running a
task's evaluation scripts. This adapter encodes exactly three benchmark-specific things:

1. **Edit surface** — allowed ranges in *baseline* line coordinates plus allowed new files. The
   ranges come from the reviewed adapter config (the deployment discovers them from the installed
   benchmark version; e.g. `mlsys-moe-load-balance` edits `eplb/custom_eplb.py` lines 62-209 in the
   currently documented revision). They are configuration, not a hard-coded benchmark constant.
2. **Harness command** — an argv list with `{repo}`, `{output}`, `{home}` and `{temp}`
   placeholders. A private deployment wraps the installed `mlsbench` scorer and must translate its
   output into the metrics document below; this adapter never parses a CLI's human output.
3. **Scoring formula** — `throughput-v1` (`iterations / seconds`) or `speedup-v1`
   (`baselineSeconds / candidateSeconds`), both maximized. Invalid/failed runs have no score.

Metrics document contract (`metricsFile`, default `metrics.json` in the output directory):

```json
{"success": true,  "iterations": 1200, "seconds": 2.5}
{"success": true,  "baselineSeconds": 3.0, "candidateSeconds": 2.5}
{"success": false, "reason": "hidden-verification-failed"}
```

`success` is the *harness's* verdict on the candidate, not a Worker claim: the Worker never
supplies this document and its own labels are recorded as untrusted metadata and never scored.
"""

import numbers
import os

from ..adapter import Adapter, JsonMetricsAdapter
from ..candidate import validate_surface
from ..errors import refuse

FORMULAS = {
    "throughput-v1": {"metric": "iterations/second", "direction": "maximize"},
    "speedup-v1": {"metric": "speedup", "direction": "maximize"},
}

_REQUIRED = ("harnessCommand", "formula", "editSurface")
_OPTIONAL = ("metricsFile", "environment")


def _number(metrics, field):
    value = metrics.get(field)
    if isinstance(value, bool) or not isinstance(value, numbers.Real):
        return None
    value = float(value)
    if value <= 0:
        return None
    return value


class MlsBenchAdapter(JsonMetricsAdapter):
    name = "mls-bench"
    version = 1

    def __init__(self, value):
        self._config = self.validate(value)
        self.formula = self._config["formula"]
        self.metric = FORMULAS[self.formula]["metric"]
        self.direction = FORMULAS[self.formula]["direction"]
        self.metrics_file = self._config.get("metricsFile", "metrics.json")
        self._surface = self._config["editSurface"]
        self._command = self._config["harnessCommand"]
        self._environment = dict(self._config.get("environment", {}))

    def validate(self, value):
        value = Adapter.validate(self, value)
        unknown = sorted(set(value) - set(_REQUIRED) - set(_OPTIONAL))
        if unknown:
            refuse("evaluator_adapter_config_invalid", fields=unknown)
        missing = sorted(set(_REQUIRED) - set(value))
        if missing:
            refuse("evaluator_adapter_config_invalid", missing=missing)
        command = value["harnessCommand"]
        if (not isinstance(command, list) or not command
                or any(not isinstance(item, str) or not item for item in command)):
            refuse("evaluator_adapter_config_invalid", field="harnessCommand")
        if not os.path.isabs(command[0]):
            refuse("evaluator_adapter_config_invalid", field="harnessCommand",
                   reason="absolute_executable_required")
        if value["formula"] not in FORMULAS:
            refuse("evaluator_adapter_config_invalid", field="formula",
                   values=sorted(FORMULAS))
        surface = validate_surface(value["editSurface"])
        metrics_file = value.get("metricsFile", "metrics.json")
        if not isinstance(metrics_file, str) or "/" in metrics_file or metrics_file.startswith("."):
            refuse("evaluator_adapter_config_invalid", field="metricsFile")
        environment = value.get("environment", {})
        if not isinstance(environment, dict) or any(
                not isinstance(name, str) or not isinstance(item, str)
                for name, item in environment.items()):
            refuse("evaluator_adapter_config_invalid", field="environment")
        return {"harnessCommand": list(command), "formula": value["formula"],
                "metricsFile": metrics_file, "editSurface": surface,
                "environment": dict(environment)}

    def edit_surface(self, manifest):
        paths = {entry["path"] for entry in manifest}
        missing = sorted(set(self._surface["allowedLineRanges"]) - paths)
        if missing:
            refuse("evaluator_edit_surface_invalid", reason="baseline_file_missing",
                   paths=missing)
        return self._surface

    def command(self, *, repo, output, home, temp):
        from ..adapter import expand
        return expand(self._command, repo=repo, output=output, home=home, temp=temp)

    def environment(self):
        return self._environment

    def score(self, metrics):
        if self.formula == "throughput-v1":
            iterations = _number(metrics, "iterations")
            seconds = _number(metrics, "seconds")
            if iterations is None or seconds is None:
                return None, "metrics_missing_or_nonpositive"
            return iterations / seconds, None
        if self.formula == "speedup-v1":
            baseline = _number(metrics, "baselineSeconds")
            candidate = _number(metrics, "candidateSeconds")
            if baseline is None or candidate is None:
                return None, "metrics_missing_or_nonpositive"
            return baseline / candidate, None
        refuse("evaluator_adapter_config_invalid", field="formula")

    def describe(self):
        described = Adapter.describe(self)
        described.update({"formula": self.formula,
                          "metricsFile": self.metrics_file})
        return described
