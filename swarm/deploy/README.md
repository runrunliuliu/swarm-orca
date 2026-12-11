# Deploy

| File | Purpose |
| --- | --- |
| `install.sh` | **First command on a new host.** Detects the workspace root, checks the environment, then hands off to `install-control-plane.sh` with the flags you passed. Read-only unless `--apply`. |
| `install-control-plane.sh` | Publishes and verifies the control plane, manages the pointer and skill links, and initializes the [Peer host policy](../docs/deploy/peer-compose-host-policy.md) when enabled with `--enable-peer`. |
| `publish_control_plane.py` | Builds a verifiable artifact from a workspace root (`plan` / `publish` / `verify`). |
| `peer_compose_policy_init.py` | Generates or checks a `peer-compose-host-v1` policy: computes the three content hashes and the two host paths from this host, and refuses placeholders, relative paths and unreachable commits. It never deploys, mints a grant, or sets `PEER_COMPOSE_HOST_POLICY`. When to change the file, who signs each value, and what each gap code means: [Peer host policy runbook](../docs/deploy/peer-compose-host-policy.md). |
| `orca-server/` | runit definition and the safe restart helper for a headless Orca server. Not part of the control plane. |

Contract: [control-plane publish](../docs/deploy/control-plane-publish.md). The control plane is the
machine-level bundle of `code/` (orchestration and readiness tooling), `private/` (models, worker
profiles, policy), `overlay/`, the workspace policy files and the five skills; a host selects one
immutable copy through `/opt/swarm/current` and keeps its own values in
`/opt/swarm/hosts/<hostname>.json`.

## New host, in order

```bash
# 1. See the plan. Nothing is written; exit 3 means changes are pending.
swarm/deploy/install.sh --source-root /path/to/workspace

# 2. Create the host-local values once (the installer prints the template and exits 78 without it).
mkdir -p /opt/swarm/hosts                     # or --artifact-root elsewhere
$EDITOR /opt/swarm/hosts/$(hostname).json

# 3. Apply, then confirm it is idempotent.
swarm/deploy/install.sh --source-root /path/to/workspace --apply
swarm/deploy/install.sh --source-root /path/to/workspace      # exit 0, "converged"
```

`sudo` is needed only when `--artifact-root` lives under a system-owned directory such as `/opt/swarm`
(`--provision` uses `mkdir -p` for user-writable roots and `sudo` otherwise, and also creates a
missing `--skills-dir`). Nothing in this repository runs any of this automatically: installing the
repository changes no host state, which is why `install.sh` exists as the single discoverable entry
point.

## Standalone / personal dev host (Linux or macOS, no private workspace)

When you only have a standalone `swarm-orca` checkout (and want a user-level install without `sudo`),
opt into `--layout standalone`:

```bash
export SWARM_ARTIFACT_ROOT="$HOME/.local/share/swarm"

# 1. Dry run (exit 3 means changes pending; pass --config-dir <dir> to bind local model configs).
swarm/deploy/install.sh --layout standalone --provision

# 2. Apply, then confirm it is idempotent.
swarm/deploy/install.sh --layout standalone --provision --apply
swarm/deploy/install.sh --layout standalone --provision        # exit 0, "converged"
```

`install.sh`, `install-control-plane.sh` and `control_plane_readiness.py` all share
`SWARM_ARTIFACT_ROOT`, `SWARM_POINTER`, `SWARM_HOST_OVERRIDE_DIR` and `SWARM_SKILLS_DIR`
(explicit flags always take precedence). Host overrides are optional in `standalone` layout unless
passed via `--host-override` or already present on disk.

## Read-only checks worth knowing

```bash
swarm/deploy/install-control-plane.sh --source-root <root>            # converged or pending
python3 -B /opt/swarm/current/code/control_plane_readiness.py --project <project> --require-pin
python3 -B /opt/swarm/current/code/deploy/publish_control_plane.py verify --artifact /opt/swarm/current
```
