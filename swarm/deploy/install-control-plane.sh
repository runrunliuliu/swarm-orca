#!/usr/bin/env bash
# Install the swarm control plane on this host, idempotently, and prove it afterwards.
#
# The artifact stays portable; this script manages host-side state:
#   * one published artifact under --artifact-root, selected by an atomic pointer switch;
#   * the five skill links, pointing at <pointer>/code/skills/<name>;
#   * a host-local values file that this script validates but never invents.
#   * a Peer host policy, initialized only when explicitly enabled with approved inputs.
#
# Two phases, so a bad artifact never becomes current:
#   A. publish without touching the pointer, then verify the artifact and run readiness against
#      it explicitly (control plane + configs + host override + its own skills).
#   B. commit: switch the pointer, update the links, then run readiness again through the
#      installed paths. Any failure in B rolls the pointer and the links back.
#
# Read-only unless --apply. Both modes print the same plan, so a dry run is real evidence.
# Exit codes: 0 converged, 3 changes would be made (read-only mode), 78 a precondition failed.
set -uo pipefail

readonly SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly PUBLISHER="$SCRIPT_DIR/publish_control_plane.py"
readonly PEER_POLICY_INIT="$SCRIPT_DIR/peer_compose_policy_init.py"
readonly SKILLS=(orca-cli orchestration swarm-orchestration worktree-delivery orca-local-redeploy)
readonly EXIT_CHANGES=3
readonly EXIT_PRECONDITION=78

SOURCE_ROOT=""
LAYOUT="workspace"
CONFIG_DIR=""
ARTIFACT_ROOT="${SWARM_ARTIFACT_ROOT:-/opt/swarm}"
POINTER="${SWARM_POINTER:-}"
SKILLS_DIR="${SWARM_SKILLS_DIR:-$HOME/.agents/skills}"
HOST_OVERRIDE=""
HOST_OVERRIDE_EXPLICIT=0
APPLY=0
PROVISION=0
ALLOW_DIRTY=0
ALLOW_UNPINNED=0
SOURCE_SUPERPROJECT="auto"
SKIP_SKILLS=0
FORCE_LINKS=0
ENABLE_PEER=0
PEER_ARGS=()
WORK=""

fail() { printf 'install-control-plane: %s\n' "$*" >&2; exit "$EXIT_PRECONDITION"; }
note() { printf '  %s\n' "$*"; }
step() { printf '\n== %s\n' "$*"; }

usage() {
  cat <<'USAGE'
Usage: install-control-plane.sh --source-root <dir> [--layout <workspace|standalone>]
                                [--config-dir <dir>] [--artifact-root <dir>] [--pointer <path>]
                                [--skills-dir <dir>] [--host-override <path>]
                                [--apply] [--check] [--provision] [--allow-dirty]
                                [--allow-unpinned-source] [--source-superproject <auto|none>]
                                [--skip-skills] [--force-links] [--enable-peer] [--help]

  --source-root <dir>      workspace holding swarm-orca/, swarm/ and skills/ (workspace layout),
                           or the swarm-orca checkout itself (standalone layout)
  --layout <workspace|standalone>
                           workspace (default): full workspace with private/, overlay/, workspace/.
                           standalone: self-contained swarm-orca checkout without a parent workspace.
  --config-dir <dir>       optional local config directory copied to config/ (standalone only)
  --artifact-root <dir>    where artifacts live (default $SWARM_ARTIFACT_ROOT or /opt/swarm)
  --pointer <path>         pointer symlink (default $SWARM_POINTER or <artifact-root>/current)
  --skills-dir <dir>       skill directory to manage (default $SWARM_SKILLS_DIR or ~/.agents/skills)
  --host-override <path>   host-local values (default $SWARM_HOST_OVERRIDE_DIR/<host>.json or
                           <artifact-root>/hosts/<hostname>.json; optional in standalone layout
                           unless passed explicitly)
  --apply                  write; without it the script only reports the plan
  --check                  explicit alias for the read-only default (no writing)
  --provision              create missing <artifact-root> (and <skills-dir>); uses mkdir for
                           user-writable parents and sudo only for system-owned paths
  --allow-dirty            publish a modified source (the artifact is then not a pin source)
  --allow-unpinned-source  publish when git cannot describe the source tree
  --source-superproject <auto|none>
                           auto (default): the source root must be a git checkout.
                           none: the source root is a plain directory, so only swarm-orca is
                           commit-pinned and the private inputs are pinned by content digest;
                           swarm-orca must still be a describable, clean checkout.
  --skip-skills            do not manage the five skill links
  --force-links            replace skill symlinks that this installer does not manage
  --enable-peer           require a valid Peer host policy, creating one on --apply if absent
                          (default ~/.config/swarm/peer-compose-host-v1.json;
                          PEER_COMPOSE_HOST_POLICY overrides it)

  For a new Peer policy, provide --peer-policy-id, --peer-archive-root, --peer-scheduler-policy,
  --peer-repo, --peer-scaffold or --peer-scaffolds for each repo, and --peer-preset.
  These take the same values as the generator's flags without the --peer- prefix.
  Optional: --peer-grant, --peer-pin-paths, --peer-workspace-dir, --peer-workspace-root,
  --peer-evaluator-config.
USAGE
}

require_value() {
  local flag="$1" value="${2:-}"
  [ -n "$value" ] || fail "$flag requires a value"
  case "$value" in --*) fail "$flag requires a value, got option $value" ;; esac
}

while [ $# -gt 0 ]; do
  case "$1" in
    --source-root) require_value "$1" "${2:-}"; SOURCE_ROOT="$2"; shift 2 ;;
    --layout)
      require_value "$1" "${2:-}"; LAYOUT="$2"
      case "$LAYOUT" in workspace|standalone) ;; *) fail "--layout must be workspace or standalone" ;; esac
      shift 2 ;;
    --config-dir) require_value "$1" "${2:-}"; CONFIG_DIR="$2"; shift 2 ;;
    --artifact-root) require_value "$1" "${2:-}"; ARTIFACT_ROOT="$2"; shift 2 ;;
    --pointer) require_value "$1" "${2:-}"; POINTER="$2"; shift 2 ;;
    --skills-dir) require_value "$1" "${2:-}"; SKILLS_DIR="$2"; shift 2 ;;
    --host-override) require_value "$1" "${2:-}"; HOST_OVERRIDE="$2"; HOST_OVERRIDE_EXPLICIT=1; shift 2 ;;
    --apply) APPLY=1; shift ;;
    --check) APPLY=0; shift ;;
    --provision) PROVISION=1; shift ;;
    --allow-dirty) ALLOW_DIRTY=1; shift ;;
    --allow-unpinned-source) ALLOW_UNPINNED=1; shift ;;
    --source-superproject)
      require_value "$1" "${2:-}"; SOURCE_SUPERPROJECT="$2"
      case "$SOURCE_SUPERPROJECT" in auto|none) ;; *) fail "--source-superproject must be auto or none" ;; esac
      shift 2 ;;
    --skip-skills) SKIP_SKILLS=1; shift ;;
    --force-links) FORCE_LINKS=1; shift ;;
    --enable-peer) ENABLE_PEER=1; shift ;;
    --peer-pin-paths) PEER_ARGS+=(--pin-paths); shift ;;
    --peer-policy-id|--peer-archive-root|--peer-scheduler-policy|--peer-repo|--peer-scaffold|--peer-scaffolds|--peer-preset|--peer-grant|--peer-workspace-dir|--peer-workspace-root|--peer-evaluator-config)
      require_value "$1" "${2:-}"; PEER_ARGS+=("--${1#--peer-}" "$2"); shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) fail "unknown argument: $1" ;;
  esac
done

POINTER="${POINTER:-$ARTIFACT_ROOT/current}"
HOST_OVERRIDE_DIR="${SWARM_HOST_OVERRIDE_DIR:-$ARTIFACT_ROOT/hosts}"
HOST_OVERRIDE="${HOST_OVERRIDE:-$HOST_OVERRIDE_DIR/$(hostname).json}"

command -v python3 >/dev/null 2>&1 || fail "python3 not found"
[ -f "$PUBLISHER" ] || fail "publisher missing next to this script: $PUBLISHER"
[ -n "$SOURCE_ROOT" ] || fail "--source-root is required"
[ -d "$SOURCE_ROOT" ] || fail "source root is not a directory: $SOURCE_ROOT"
if [ -n "$CONFIG_DIR" ] && [ "$LAYOUT" != "standalone" ]; then
  fail "--config-dir is only valid with --layout standalone"
fi
if [ "$ENABLE_PEER" = 0 ] && [ "${#PEER_ARGS[@]}" -ne 0 ]; then
  fail "--peer-* inputs require --enable-peer"
fi

publisher() { python3 -B "$PUBLISHER" "$@"; }
peer_policy() {
  local mode="$1"
  shift
  python3 -B "$PEER_POLICY_INIT" --install "$mode" "$@" ${PEER_ARGS[@]+"${PEER_ARGS[@]}"}
}
resolve_path() { python3 -B -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "$1"; }
cleanup_work() { [ -n "$WORK" ] && [ -d "$WORK" ] && rm -rf "$WORK"; }

provision_dir() {
  local dir="$1" probe="$1"
  while [ ! -e "$probe" ] && [ "$probe" != "/" ]; do
    probe="$(dirname "$probe")"
  done
  if [ -d "$probe" ] && [ -w "$probe" ]; then
    mkdir -p "$dir"
  else
    sudo install -d -m 0755 -o "$(id -un)" -g "$(id -gn)" "$dir"
  fi
}

# ---------------------------------------------------------------- rollback

ROLLBACK_ARMED=0
POINTER_EXISTED=0
PREVIOUS_POINTER=""
PREVIOUS_LINKS=()
CREATED_LINKS=()
PREVIOUS_TEMP=()

temp_link_for() {
  # A unique directory in the destination's parent: `ln -s` into it cannot collide, and the
  # rename target stays on the same filesystem.
  local destination="$1"
  mktemp -d "$(dirname "$destination")/.install-cp.XXXXXX"
}

link_atomically() {
  # Args: <link path> <target>. Never uses `ln -f` or GNU-only `mv -T`: create a temp symlink in a
  # unique directory next to the destination and replace it via POSIX os.replace (Linux & macOS).
  local path="$1" target="$2" holder temp
  holder="$(temp_link_for "$path")" || return 1
  temp="$holder/link"
  if ! ln -s "$target" "$temp"; then rm -rf "$holder"; return 1; fi
  if [ ! -L "$temp" ]; then rm -rf "$holder"; return 1; fi
  if ! python3 -B -c 'import os, sys; os.replace(sys.argv[1], sys.argv[2])' "$temp" "$path"; then
    rm -rf "$holder"; return 1
  fi
  rmdir "$holder" 2>/dev/null || true
  return 0
}

rollback() {
  local status=$?
  [ "$ROLLBACK_ARMED" = 1 ] || { cleanup_work; return 0; }
  ROLLBACK_ARMED=0
  printf 'install-control-plane: rolling back\n' >&2
  for entry in "${PREVIOUS_LINKS[@]+"${PREVIOUS_LINKS[@]}"}"; do
    link_atomically "${entry%%|*}" "${entry#*|}" \
      && printf '  restored %s -> %s\n' "${entry%%|*}" "${entry#*|}" >&2
  done
  for entry in "${CREATED_LINKS[@]+"${CREATED_LINKS[@]}"}"; do
    [ -L "$entry" ] && rm -f "$entry" && printf '  removed %s\n' "$entry" >&2
  done
  if [ "$POINTER_EXISTED" = 1 ]; then
    link_atomically "$POINTER" "$PREVIOUS_POINTER" \
      && printf '  pointer restored to %s\n' "$PREVIOUS_POINTER" >&2
  else
    [ -L "$POINTER" ] && rm -f "$POINTER" && printf '  pointer removed (it did not exist before)\n' >&2
  fi
  cleanup_work
  return "$status"
}
trap rollback EXIT

# ---------------------------------------------------------------- plan

step "plan"
plan_args=(plan --source-root "$SOURCE_ROOT" --layout "$LAYOUT" --json)
if [ "$LAYOUT" = "workspace" ]; then
  plan_args+=(--source-superproject "$SOURCE_SUPERPROJECT")
elif [ "$SOURCE_SUPERPROJECT" != "auto" ]; then
  fail "--source-superproject is not used with --layout standalone"
fi
[ -n "$CONFIG_DIR" ] && plan_args+=(--config-dir "$CONFIG_DIR")
plan_json="$(publisher "${plan_args[@]}")" || fail "publisher plan failed"
read -r build_id dirty unpinned superproject config_source < <(printf '%s' "$plan_json" | python3 -B -c '
import json, sys
report = json.load(sys.stdin)
source = report["source"]
print(report["buildId"], source.get("dirty"), bool(source.get("unpinned")),
      source.get("superproject") or "commit",
      source.get("configSource") or "private")')
note "buildId:   $build_id"
if [ "$LAYOUT" = "standalone" ]; then
  note "source:    layout=standalone config=$config_source dirty=$dirty unpinned=$unpinned"
else
  note "source:    superproject=$superproject dirty=$dirty unpinned=$unpinned"
fi
note "artifact:  $ARTIFACT_ROOT/swarm-control-plane-$build_id"
note "pointer:   $POINTER"
note "override:  $HOST_OVERRIDE"

# ---------------------------------------------------------------- preconditions

step "Peer host policy"
peer_flags=()
[ "$ENABLE_PEER" = 1 ] && peer_flags+=(--enable-peer)
peer_policy plan ${peer_flags[@]+"${peer_flags[@]}"}
peer_status=$?
case "$peer_status" in
  0|3) ;;
  *) fail "Peer host policy check failed (exit $peer_status)" ;;
esac

step "preconditions"
if [ "$dirty" = "True" ] && [ "$ALLOW_DIRTY" = 0 ]; then
  fail "source is dirty; commit it or pass --allow-dirty (a dirty artifact is not a pin source)"
fi
if [ "$unpinned" = "True" ] && [ "$ALLOW_UNPINNED" = 0 ]; then
  fail "git cannot describe the source; pass --allow-unpinned-source to publish anyway"
fi
USE_HOST_OVERRIDE=1
if [ ! -f "$HOST_OVERRIDE" ]; then
  if [ "$LAYOUT" = "standalone" ] && [ "$HOST_OVERRIDE_EXPLICIT" = 0 ]; then
    USE_HOST_OVERRIDE=0
    note "host override: absent (optional in standalone layout; create $HOST_OVERRIDE to bind host paths)"
  else
    cat >&2 <<EOF
install-control-plane: host override missing: $HOST_OVERRIDE

Write it first; this script will not guess host paths:

{
  "schemaVersion": 1,
  "label": "<host label>",
  "hostnames": ["$(hostname)"],
  "verifiedOn": "$(date -u +%Y-%m-%d)",
  "paths": {
    "worktreeBase": "/absolute/worktree/base",
    "artifactRoot": "$ARTIFACT_ROOT",
    "serverCli": "/absolute/executable/orca-server-cli"
  },
  "runtime": {"default": "<runtime name>", "legacy": "<runtime name>"},
  "projectSetups": {"<repo name>": "<setup id>"}
}
EOF
    exit "$EXIT_PRECONDITION"
  fi
fi

# Validate the host override before anything is written. Only possible when a control plane is
# already installed; a first install is covered by the phase-A probe on the new artifact.
if [ -L "$POINTER" ] && [ -d "$(resolve_path "$POINTER" 2>/dev/null)" ]; then
  installed="$(resolve_path "$POINTER")"
  preflight_args=(--project "$SOURCE_ROOT" --control-plane "$installed")
  if [ "$USE_HOST_OVERRIDE" = 1 ]; then
    preflight_args+=(--require-host-override --host-override "$HOST_OVERRIDE")
  fi
  if [ "$SKIP_SKILLS" = 0 ] && [ -d "$SKILLS_DIR" ]; then
    preflight_args+=(--skills-dir "$SKILLS_DIR")
  else
    preflight_args+=(--skills-dir "$installed/code/skills")
  fi
  if ! preflight="$(
      SWARM_HOST_OVERRIDE_DIR="$(dirname "$HOST_OVERRIDE")" \
      python3 -B "$installed/code/control_plane_readiness.py" "${preflight_args[@]}" 2>&1
    )"; then
    printf '%s\n' "$preflight" >&2
    fail "pre-flight check failed against the installed control plane (host override, skills, configs or overlay): $HOST_OVERRIDE"
  fi
  note "installed control plane, host override and installed skills validated before writing"
fi

if [ ! -d "$ARTIFACT_ROOT" ] && [ "$PROVISION" = 0 ]; then
  fail "artifact root is missing: $ARTIFACT_ROOT (pass --provision to create it)"
fi
[ -d "$ARTIFACT_ROOT" ] && [ ! -w "$ARTIFACT_ROOT" ] \
  && fail "artifact root is not writable by $(id -un): $ARTIFACT_ROOT"

# ---------------------------------------------------------------- artifact

step "artifact"
artifact="$ARTIFACT_ROOT/swarm-control-plane-$build_id"
needs_publish=1
changes=0
[ "$peer_status" = 3 ] && changes=$((changes + 1))
if [ -d "$artifact" ]; then
  if publisher verify --artifact "$artifact" >/dev/null 2>&1; then
    needs_publish=0
    note "already published and verified: $(basename "$artifact")"
  else
    fail "artifact exists but does not verify: $artifact"
  fi
else
  note "will publish $(basename "$artifact")"
  changes=$((changes + 1))
fi

# ---------------------------------------------------------------- skills

step "skills"
skill_changes=()
create_skills_dir=0
if [ "$SKIP_SKILLS" = 1 ]; then
  note "skipped (--skip-skills)"
elif [ ! -d "$SKILLS_DIR" ]; then
  if [ "$PROVISION" = 0 ]; then
    fail "skills directory missing: $SKILLS_DIR (pass --provision to create it)"
  fi
  create_skills_dir=1
  note "will create skills directory: $SKILLS_DIR"
  for name in "${SKILLS[@]}"; do
    wanted="$POINTER/code/skills/$name"
    note "$name: will create $wanted"
    skill_changes+=("$name")
    changes=$((changes + 1))
  done
else
  for name in "${SKILLS[@]}"; do
    entry="$SKILLS_DIR/$name"
    wanted="$POINTER/code/skills/$name"
    if [ -L "$entry" ]; then
      current="$(readlink "$entry")"
      if [ "$current" = "$wanted" ]; then
        note "$name: ok"
        continue
      fi
      case "$current" in
        "$ARTIFACT_ROOT"/*|"$ARTIFACT_ROOT") note "$name: will follow $wanted (was $current)" ;;
        *)
          if [ "$FORCE_LINKS" = 0 ]; then
            fail "$name points at a link this installer does not manage: $current (pass --force-links)"
          fi
          note "$name: will replace unmanaged link $current"
          ;;
      esac
    elif [ -e "$entry" ]; then
      fail "$name exists and is not a symlink; refusing to replace it: $entry"
    else
      note "$name: will create $wanted"
    fi
    skill_changes+=("$name")
    changes=$((changes + 1))
  done
fi

# ---------------------------------------------------------------- verdict

step "verdict"
if [ "$changes" -eq 0 ]; then
  note "converged; nothing to do"
  exit 0
fi
note "$changes change(s) required"
if [ "$APPLY" = 0 ]; then
  note "read-only: pass --apply to perform them"
  exit "$EXIT_CHANGES"
fi

# ---------------------------------------------------------------- phase A: never touch the pointer

step "phase A: publish and prove the artifact"
if [ "$PROVISION" = 1 ] && [ ! -d "$ARTIFACT_ROOT" ]; then
  provision_dir "$ARTIFACT_ROOT" || fail "provisioning failed: $ARTIFACT_ROOT"
  note "created $ARTIFACT_ROOT"
fi

if [ "$needs_publish" = 1 ]; then
  publish_args=(publish --source-root "$SOURCE_ROOT" --layout "$LAYOUT" --artifact-root "$ARTIFACT_ROOT")
  [ "$LAYOUT" = "workspace" ] && publish_args+=(--source-superproject "$SOURCE_SUPERPROJECT")
  [ -n "$CONFIG_DIR" ] && publish_args+=(--config-dir "$CONFIG_DIR")
  [ "$ALLOW_DIRTY" = 1 ] && publish_args+=(--allow-dirty)
  [ "$ALLOW_UNPINNED" = 1 ] && publish_args+=(--allow-unpinned-source)
  publisher "${publish_args[@]}" || fail "publish failed"
fi
publisher verify --artifact "$artifact" >/dev/null || fail "artifact does not verify: $artifact"
note "artifact verified"

readiness=(python3 -B "$artifact/code/control_plane_readiness.py")
probe=(--control-plane "$artifact" --skills-dir "$artifact/code/skills")
if [ "$USE_HOST_OVERRIDE" = 1 ]; then
  probe+=(--require-host-override --host-override "$HOST_OVERRIDE")
fi
if [ "$dirty" = "True" ] || [ "$unpinned" = "True" ]; then
  note "pin check skipped for the artifact probe: dirty=$dirty unpinned=$unpinned"
else
  probe+=(--require-pin)
fi
if ! probe_output="$(SWARM_HOST_OVERRIDE_DIR="$(dirname "$HOST_OVERRIDE")" \
                     "${readiness[@]}" --project "$SOURCE_ROOT" "${probe[@]}" 2>&1)"; then
  printf '%s\n' "$probe_output" >&2
  fail "artifact failed the readiness probe (nothing was changed on this host)"
fi
note "artifact passed the readiness probe"

# ---------------------------------------------------------------- phase B: commit with rollback

step "phase B: switch and link"
if [ -L "$POINTER" ]; then
  POINTER_EXISTED=1
  PREVIOUS_POINTER="$(readlink "$POINTER")"
fi
WORK="$(mktemp -d)"
ROLLBACK_ARMED=1

if [ "$(readlink "$POINTER" 2>/dev/null)" != "$artifact" ]; then
  link_atomically "$POINTER" "$artifact" || fail "pointer switch failed"
  note "pointer -> $artifact"
else
  note "pointer already at $artifact"
fi

if [ "$SKIP_SKILLS" = 0 ]; then
  if [ "$create_skills_dir" = 1 ] && [ ! -d "$SKILLS_DIR" ]; then
    provision_dir "$SKILLS_DIR" || fail "creating skills directory failed: $SKILLS_DIR"
    note "created $SKILLS_DIR"
  fi
  for name in "${skill_changes[@]+"${skill_changes[@]}"}"; do
    entry="$SKILLS_DIR/$name"
    wanted="$POINTER/code/skills/$name"
    if [ -L "$entry" ]; then
      PREVIOUS_LINKS+=("$entry|$(readlink "$entry")")
    else
      CREATED_LINKS+=("$entry")
    fi
    link_atomically "$entry" "$wanted" || fail "linking $name failed"
    note "$name -> $(readlink "$entry")"
  done
fi

step "verify"
verify_skills="$SKILLS_DIR"
# With --skip-skills the links are somebody else's business: verify the artifact's own skills.
[ "$SKIP_SKILLS" = 1 ] && verify_skills="$POINTER/code/skills"
probe=(--project "$SOURCE_ROOT" --pointer "$POINTER" --skills-dir "$verify_skills")
if [ "$USE_HOST_OVERRIDE" = 1 ]; then
  probe+=(--require-host-override --host-override "$HOST_OVERRIDE")
fi
if [ "$dirty" = "True" ] || [ "$unpinned" = "True" ]; then
  note "pin check skipped: this artifact is not a pin source (dirty=$dirty unpinned=$unpinned)"
else
  probe+=(--require-pin)
fi
SWARM_HOST_OVERRIDE_DIR="$(dirname "$HOST_OVERRIDE")" \
  python3 -B "$POINTER/code/control_plane_readiness.py" "${probe[@]}" || fail "readiness failed after the switch"

if [ "$peer_status" = 3 ]; then
  step "initialize Peer host policy"
  peer_policy apply --enable-peer || fail "Peer host policy initialization failed"
fi

ROLLBACK_ARMED=0
cleanup_work
note "ready"
exit 0
