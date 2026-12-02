# MLS-Bench Local Conda Installation and Deployment Guide

This guide describes how to install and run [Imbernoulli/MLS-Bench](https://github.com/Imbernoulli/MLS-Bench) on a Linux host that does **not** have Docker or Apptainer/Singularity, using MLS-Bench's native `container_runtime: local` (Local Conda) backend. It uses the pure-CPU task `mlsys-moe-load-balance` (`eplb` package) as the reference workload.

> [!NOTE]
> This document is a reusable technical procedure. It contains no host-specific credentials, paths, or execution authorization; confirm target host policy and authorization before installing software or running agents.

## 1. Applicability and Preconditions

Use this guide when:

- The target host is Linux (`x86_64` or `aarch64`) without Docker or Apptainer.
- The target MLS-Bench task does **not** require a GPU (or the host satisfies the task's GPU count).
- You want to run the standard `mlsbench` CLI workflow (`fetch` / `build` / `baseline` / `agent` / `score`) with per-package Conda isolation rather than manually reconstructing dependencies from a task `Dockerfile`.

### Verifying Task Hardware Requirements (`mlsys-moe-load-balance`)

Before building any environment on a CPU-only host, verify the task metadata in `Imbernoulli/MLS-Bench`:

| Item | Verified Value (`mlsys-moe-load-balance`) |
| --- | --- |
| Package | `eplb` |
| `task.toml` `[environment]` | `gpus = 0`, `cpus = 4`, `memory_mb = 8192`, `storage_mb = 10240` |
| `tests/meta/gpu_count` | `0` |
| Editable surface | `eplb/custom_eplb.py` (lines 62–209) |
| Eval scripts (`tests/meta/config.json`) | `scripts/moe_small.sh` (`deepseek-v3`), `scripts/moe_medium.sh` (`qwen3-moe`), `scripts/moe_large.sh` (`deepseek-v2`), `scripts/moe_stress.sh` (`stress-skew`, hidden) |
| Built-in baselines | `greedy`, `zigzag`, `flat_zigzag` |

### Host Pre-Flight Checks

Confirm before installing:

1. Architecture and OS: `uname -sm`
2. Free disk space: at least 15–20 GiB free under `<CONDA_ROOT>` and `<MLS_BENCH_ROOT>` (Miniforge + Conda package cache + task data).
3. Network reachability to GitHub (`github.com`), Conda-Forge (`conda-forge.org`), PyPI, and Hugging Face (`huggingface.co`, used by `mlsbench fetch`).
4. Confirm `<CONDA_ROOT>` and `<MLS_BENCH_ROOT>` do not already exist or collide with existing tooling.

## 2. Step 1 — Install Isolated Miniforge

Install Miniforge in batch mode without running `conda init`, so the host's default shell, `PATH`, and system Python remain untouched:

```bash
CONDA_ROOT="<CONDA_ROOT>"          # e.g. "$HOME/miniforge3"
ARCH="$(uname -m)"                 # x86_64 or aarch64
INSTALLER="/tmp/Miniforge3-Linux-${ARCH}.sh"

curl -fsSL "https://github.com/conda-forge/miniforge/releases/latest/download/Miniforge3-Linux-${ARCH}.sh" \
  -o "$INSTALLER"
bash "$INSTALLER" -b -p "$CONDA_ROOT"
rm -f "$INSTALLER"

"$CONDA_ROOT/bin/conda" config --set auto_activate_base false
"$CONDA_ROOT/bin/conda" --version
```

Isolation rules:

- Do **not** run `conda init` against `~/.bashrc` / `~/.zshrc` on hosts that run other Python/Node services.
- Activate Conda only inside the dedicated subshell or terminal session used for MLS-Bench:
  ```bash
  source "$CONDA_ROOT/etc/profile.d/conda.sh"
  ```

## 3. Step 2 — Clone and Install `MLS-Bench`

Create a dedicated Conda environment for the `mlsbench` CLI (Python 3.10+, recommended 3.11):

```bash
MLS_BENCH_ROOT="<MLS_BENCH_ROOT>"  # e.g. "$HOME/mls-bench"
mkdir -p "$MLS_BENCH_ROOT"
cd "$MLS_BENCH_ROOT"

git clone https://github.com/Imbernoulli/MLS-Bench.git
cd MLS-Bench

source "$CONDA_ROOT/etc/profile.d/conda.sh"
conda create -y -n mlsbench-cli python=3.11
conda activate mlsbench-cli
pip install -e ".[agent]"

mlsbench --help
```

## 4. Step 3 — Configure `container_runtime: local`

Create a local config file (for example `configs/local-cpu.yaml`) based on the repository's existing `configs/` templates:

```yaml
container_runtime: local

# Do NOT include a `slurm:` section when using `container_runtime: local`:
# both the local Conda backend and SLURM attempt to schedule jobs.

# Configure model providers only when running `mlsbench agent`.
# Prefer environment-variable references or a mode-600 untracked config file;
# never commit API keys to git.
```

Notes:

- Verify the exact schema against the cloned repository's `configs/` templates before running, as provider keys and optional agent settings can evolve across commits.
- Keep any config file containing provider credentials outside version control with `chmod 600`.

## 5. Step 4 — Fetch and Build `mlsys-moe-load-balance`

Inside the `mlsbench-cli` Conda environment:

```bash
cd "$MLS_BENCH_ROOT/MLS-Bench"
source "$CONDA_ROOT/etc/profile.d/conda.sh"
conda activate mlsbench-cli

# Fetch task assets and evaluation scripts
mlsbench fetch --name mlsys-moe-load-balance

# Build the dedicated Conda environment for the `eplb` package
mlsbench build mlsys-moe-load-balance --config configs/local-cpu.yaml
```

## 6. Step 5 — Pin CPU Thread Count on High-Core-Count Hosts

In the task's `environment/Dockerfile`, MLS-Bench explicitly pins OpenMP/BLAS/PyTorch thread pools to `4` (matching `task.toml`'s `cpus = 4`). On a high-core-count host, leaving these unset causes libraries to spawn one thread per host core and spend CPU time on context switching, severely slowing CPU-bound evaluations.

Export these variables before running `baseline`, `agent`, or `score`:

```bash
export OMP_NUM_THREADS=4
export OMP_THREAD_LIMIT=4
export MKL_NUM_THREADS=4
export OPENBLAS_NUM_THREADS=4
export NUMEXPR_NUM_THREADS=4
export NUMEXPR_MAX_THREADS=4
export VECLIB_MAXIMUM_THREADS=4
export BLIS_NUM_THREADS=4
```

## 7. Step 6 — Baseline Smoke Test and Scoring

Run a built-in baseline first (no LLM API calls required) to confirm the local Conda environment, task scripts, and scorer work end to end:

```bash
mlsbench baseline mlsys-moe-load-balance \
  --name greedy \
  --config configs/local-cpu.yaml

mlsbench score task mlsys-moe-load-balance
```

Once the baseline passes and scores cleanly, run an agent run (with provider credentials configured in the environment/config):

```bash
mlsbench agent mlsys-moe-load-balance \
  --model <your-model> \
  --config configs/local-cpu.yaml
```

## 8. Rollback and Cleanup

Because Miniforge is installed without shell init hooks, removal is self-contained:

```bash
rm -rf "$MLS_BENCH_ROOT" "$CONDA_ROOT"
```

After cleanup, verify that `which python3` and other host tools still resolve to their pre-install paths.
