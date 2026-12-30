#!/usr/bin/env bash
# First-run entry point: install the swarm control plane on a host that has this checkout.
#
# Why this exists: `install-control-plane.sh` is the mechanism, but a first-time user has no way
# to know it is needed. This is the one command to show them. It detects the source root, checks
# the environment, prints what it is about to do, then hands off to the installer. It adds no
# behaviour of its own: same flags, same read-only default, same exit codes.
#
#   ./swarm/deploy/install.sh --source-root /path/to/workspace --apply
#
# Read-only unless --apply. Nothing calls this automatically.
set -uo pipefail

readonly SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly INSTALLER="$SCRIPT_DIR/install-control-plane.sh"
readonly EXIT_PRECONDITION=78

note() { printf '  %s\n' "$*"; }
step() { printf '\n== %s\n' "$*"; }
fail() { printf 'install: %s\n' "$*" >&2; exit "$EXIT_PRECONDITION"; }

SOURCE_ROOT=""
LAYOUT="workspace"
ARTIFACT_ROOT="${SWARM_ARTIFACT_ROOT:-/opt/swarm}"
POINTER="${SWARM_POINTER:-}"
PASSTHROUGH=()

require_value() {
  local flag="$1" value="${2:-}"
  [ -n "$value" ] || fail "$flag requires a value"
  case "$value" in --*) fail "$flag requires a value, got option $value" ;; esac
}

while [ $# -gt 0 ]; do
  case "$1" in
    --source-root) require_value "$1" "${2:-}"; SOURCE_ROOT="$2"; PASSTHROUGH+=("$1" "$2"); shift 2 ;;
    --layout)
      require_value "$1" "${2:-}"; LAYOUT="$2"
      case "$LAYOUT" in workspace|standalone) ;; *) fail "--layout must be workspace or standalone" ;; esac
      PASSTHROUGH+=("$1" "$2"); shift 2 ;;
    --artifact-root) require_value "$1" "${2:-}"; ARTIFACT_ROOT="$2"; PASSTHROUGH+=("$1" "$2"); shift 2 ;;
    --pointer) require_value "$1" "${2:-}"; POINTER="$2"; PASSTHROUGH+=("$1" "$2"); shift 2 ;;
    --help|-h)
      cat <<'USAGE'
Usage: install.sh [--source-root <dir>] [--layout <workspace|standalone>] [installer flags...]

  The first command to run on a new host. Without --source-root:
    * workspace layout (default): detects the checkout's parent when it holds swarm-orca/, swarm/ and skills/.
    * standalone layout (--layout standalone): uses this swarm-orca checkout itself (no private workspace).

  Installer flags are passed through unchanged:
    --layout <workspace|standalone> --config-dir <dir>
    --artifact-root <dir> --pointer <path> --skills-dir <dir> --host-override <path>
    --apply --check --provision --allow-dirty --allow-unpinned-source
    --source-superproject <auto|none>
    --skip-skills --enable-skill <name>
    --enable-peer [--peer-* inputs] (see install-control-plane.sh --help)
USAGE
      exit 0 ;;
    *) PASSTHROUGH+=("$1"); shift ;;
  esac
done

[ -f "$INSTALLER" ] || fail "installer missing next to this script: $INSTALLER"
command -v python3 >/dev/null 2>&1 || fail "python3 is required"
command -v git >/dev/null 2>&1 || fail "git is required (the publisher records the source commit)"

resolve_path() { python3 -B -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "$1"; }
POINTER="${POINTER:-$ARTIFACT_ROOT/current}"

step "environment"
note "checkout: $(cd "$SCRIPT_DIR/../.." && pwd)"
note "layout:   $LAYOUT"
if command -v orca >/dev/null 2>&1; then
  orca_path="$(command -v orca)"
  note "orca CLI: $orca_path -> $(resolve_path "$orca_path")"
else
  note "orca CLI: not on PATH — install it first if this host will run Agent sessions;"
  note "           the control plane itself does not need it for readiness."
fi
if [ -e /opt/orca/current ]; then
  note "orca build: $(resolve_path /opt/orca/current)"
else
  note "orca build: /opt/orca/current not found"
fi

step "source root"
looks_like_source_root() {
  local candidate="$1"
  [ -d "$candidate/swarm-orca/swarm" ] && [ -d "$candidate/swarm" ] && [ -d "$candidate/skills" ]
}

looks_like_standalone_root() {
  local candidate="$1"
  [ -d "$candidate/swarm" ] && [ -f "$candidate/ARTIFACT.md" ]
}

checkout_root="$(cd "$SCRIPT_DIR/../.." && pwd)"
if [ "$LAYOUT" = "standalone" ]; then
  if [ -n "$SOURCE_ROOT" ]; then
    looks_like_standalone_root "$SOURCE_ROOT" \
      || fail "--source-root in standalone layout must contain swarm/ and ARTIFACT.md: $SOURCE_ROOT"
    note "using --source-root: $SOURCE_ROOT"
  else
    looks_like_standalone_root "$checkout_root" \
      || fail "this checkout does not look like a standalone swarm-orca root: $checkout_root"
    SOURCE_ROOT="$checkout_root"
    note "using standalone checkout: $SOURCE_ROOT"
    PASSTHROUGH+=(--source-root "$SOURCE_ROOT")
  fi
elif [ -n "$SOURCE_ROOT" ]; then
  looks_like_source_root "$SOURCE_ROOT" \
    || fail "--source-root must contain swarm-orca/swarm, swarm/ and skills/: $SOURCE_ROOT"
  note "using --source-root: $SOURCE_ROOT"
else
  checkout_parent="$(cd "$checkout_root/.." && pwd)"
  # The detected root must own *this* checkout: a sibling or renamed copy with the same layout
  # would otherwise let the script publish a different tree than the one being run.
  if looks_like_source_root "$checkout_parent" \
     && [ "$(resolve_path "$checkout_root")" = "$(resolve_path "$checkout_parent/swarm-orca")" ]; then
    SOURCE_ROOT="$checkout_parent"
    note "detected workspace root: $SOURCE_ROOT"
    note "(it provides swarm-orca/swarm, swarm/ and skills/ for this checkout)"
  elif looks_like_source_root "$checkout_parent"; then
    fail "detected workspace $checkout_parent does not own this checkout: $checkout_root
       (its swarm-orca/ is $(resolve_path "$checkout_parent/swarm-orca")); pass --source-root explicitly"
  else
    cat >&2 <<EOF
install: cannot find the workspace root that holds swarm-orca/, swarm/ and skills/.

Pass the workspace root explicitly:

  $(basename "$0") --source-root /path/to/workspace --apply

Or, for a standalone swarm-orca checkout without a private workspace (for example a personal dev host):

  $(basename "$0") --layout standalone --artifact-root "\$HOME/.local/share/swarm" --provision --apply

A checkout embedded as a submodule usually has the workspace root one level up; a standalone clone
does not, and then either private policy inputs come from --source-root or you opt into --layout standalone.
EOF
    exit "$EXIT_PRECONDITION"
  fi
  PASSTHROUGH+=(--source-root "$SOURCE_ROOT")
fi

step "control plane"
printf '\nHanding off to install-control-plane.sh (read-only unless --apply):\n'
"$INSTALLER" "${PASSTHROUGH[@]}"
status=$?

case "$status" in
  0) printf '\nDone. Next: `orca terminal create` in any project and run the readiness check\n'
     printf '      python3 -B %s/code/control_plane_readiness.py --project <project> --pointer %s\n' "$POINTER" "$POINTER" ;;
  3) printf '\nNothing was written. Re-run the same command with --apply.\n' ;;
  *) : ;;
esac
exit "$status"
