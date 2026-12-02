# MLS-Bench evaluator adapter (D5)

> **Status:** public, reusable adapter code with D-level tests only. No MLS-Bench installation,
> dataset, task slot or scorer was executed for this change; the tests use a synthetic fixture
> harness. Real calibration and hidden-data runs require separate authorization.

The adapter is the benchmark-aware part of the evaluator protocol
([generic protocol](evaluator.md)). It owns exactly three things and the core owns none of them:

1. the editable surface, in **baseline** line coordinates;
2. the harness command, as an argv list with four fixed placeholders;
3. the scoring formula and its direction.

## 1. `adapterConfig`

```jsonc
{
  "harnessCommand": ["/opt/mls-bench/bin/mlsbench-wrapper",
                     "--repo", "{repo}", "--output", "{output}"],
  "formula": "throughput-v1",
  "metricsFile": "metrics.json",
  "editSurface": {
    "allowedLineRanges": {"eplb/custom_eplb.py": [[62, 209]]},
    "allowedNewFiles": [],
    "deletableFiles": []
  },
  "environment": {"MLS_BENCH_TASK": "mlsys-moe-load-balance"}
}
```

| Field | Required | Meaning |
| --- | --- | --- |
| `harnessCommand` | yes | argv list, never a shell string. `argv[0]` must be an absolute path; no `PATH` lookup, no free-text command from a Worker. |
| `formula` | yes | `throughput-v1` or `speedup-v1` (see §3). |
| `metricsFile` | no | file name inside the output directory, default `metrics.json`; no `/`, no leading dot. |
| `editSurface` | yes | `allowedLineRanges`, `allowedNewFiles`, `deletableFiles`; see §2. |
| `environment` | no | literal, non-secret values added to the child environment. Credential-shaped names are refused. |

Placeholders: `{repo}` (reconstructed candidate tree), `{output}` (metrics directory), `{home}` and
`{temp}` (sandbox-only directories). Any other `{...}` token is a config error. Values are
substituted as plain argv elements; a `;` or `$(...)` inside an element is never executed.

The public example is [peer-evaluator-config.example.json](../../examples/peer-evaluator-config.example.json).
It is validated by a test, so a schema drift fails there instead of silently producing an unusable
config. Deployment-specific values (real harness paths, package locations, dataset roots) belong in
the private execution plan, not in the committed example.

## 2. Edit surface

`allowedLineRanges` maps a baseline-relative path to inclusive 1-based line ranges. The ranges come
from the installed benchmark version: for the currently documented `mlsys-moe-load-balance`
revision the editable file is `eplb/custom_eplb.py`, lines 62–209 (see
[the local installation guide](../deploy/mls-bench-local-conda.md)). Treat that as a value to
verify against the installed checkout, not as a permanent benchmark constant — a version bump can
move the region, and the adapter refuses a range whose baseline file is absent.

Semantics (identical in the core for every adapter):

- a replacement or deletion is allowed when its baseline extent is contained in a declared range;
- an insertion at baseline boundary `p` (before baseline line `p`) is allowed when
  `start <= p <= end + 1`, so the two region edges are inside and one line outside is not;
- candidate line numbers are irrelevant: a worker that inserts lines above a region does not move
  a later edit into it;
- files without a range, removal of a file not listed in `deletableFiles`, and new files outside
  `allowedNewFiles` are refused with `evaluator_edit_outside_surface`;
- candidates must be UTF-8 text (`evaluator_edit_unsupported_file` otherwise).

Only the submitted files are rebuilt over the baseline. Edits elsewhere in a member worktree are
outside the candidate and are not covered by a validity claim.

## 3. Metrics document and formulas

The harness is a deployment-side wrapper around the installed benchmark/scoring command; the
wrapper translates whatever that installed version prints into this document, because CLI output
formats are not a stable contract. The document is written to `<output>/<metricsFile>`:

```jsonc
{"success": true,  "iterations": 1200, "seconds": 2.5}       // throughput-v1
{"success": true,  "baselineSeconds": 3.0, "candidateSeconds": 2.5}  // speedup-v1
{"success": false, "reason": "verification-failed"}
```

| Formula | Score | Direction | Metric label |
| --- | --- | --- | --- |
| `throughput-v1` | `iterations / seconds` | maximize | `iterations/second` |
| `speedup-v1` | `baselineSeconds / candidateSeconds` | maximize | `speedup` |

Rules:

- `success` is the harness's verification verdict. `success: false` is `invalid`; it is not a
  Worker claim and cannot be overridden by the submission's `claimed` metadata.
- Missing, unparsable, oversized or symlinked metrics, a non-zero exit, a non-finite score, or a
  formula that cannot read its fields is `error`; a wall-clock overrun is `timeout`.
- Changing a formula changes what "best" means: bump the adapter `version` and update the private
  plan's config hash. Do not redefine an existing formula in place.

## 4. Harness command and environment

The wrapper should:

- accept the reconstructed repository and output directory as the only location inputs;
- run with the task's declared thread count (for the documented `mlsys-moe-load-balance` metadata
  this is 4; the runner exports `OMP_*`/`MKL_*`/`OPENBLAS_*`/`NUMEXPR_*`/`VECLIB_*`/`BLIS_*` from
  the configured `threads` value, but a wrapper that needs a different fixed value must set it in
  `environment` and document why);
- write the metrics document and exit zero on a completed evaluation, non-zero only for a harness
  failure;
- never require an inherited credential, a provider key or a Conda activation shell: the child
  environment is an allowlist, so use an absolute interpreter path and literal `environment`
  values.

The `taskset`/`cpuAffinity` setting is CPU affinity only. It does not reserve physical cores;
topology, SMT siblings, cpusets and co-tenancy need separate verification before a timing
comparison is claimed as controlled.

## 5. Calibration with this adapter

1. Pin the benchmark checkout, package/scaffold commit, scorer and harness wrapper versions and the
   task metadata; record the editable range discovered from that revision.
2. Run the built-in baselines in the evaluation slots and thread settings used for candidates, with
   the declared warmup/repetition policy.
3. Measure score variance and queue/service time at one slot and at the planned slot count.
   Declare a noise threshold; if it fails, fix or recalibrate before collecting samples.
4. Keep hidden sets operator-only. Select the candidate first (frozen public selection), then run
   any hidden scoring and report it as an overlay, never as the selector.
5. Do not modify an upstream benchmark checkout, hidden dataset or public leaderboard as a side
   effect.

No calibration was run for this change. The numbers above are formula definitions, not measured
scores.

## 6. Public boundary

Committed adapter code, the schema example and the synthetic tests contain no host paths, private
Conda locations, credentials, real calibration/submission values, hidden-set names or live Run
identifiers. A deployment config containing any of those is private and must not be committed; only
its hash belongs in the trial plan.
