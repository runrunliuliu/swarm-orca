#!/bin/sh
# Fixture: the shape issue #88 reported — a launch wrapper whose prompt
# pass-through lives on one dedicated branch only, while the branch actually
# used keeps the flags (`--yolo`) and drops the positional brief.
#
# It starts the agent, exits 0 and prints nothing. The agent's TUI is healthy
# and its input box is empty, so no process, exit code or identifier can show
# that the task never arrived: only a delivery observation can.
#
#   AGENT_CLI=<stub> sh prompt-swallowing-wrapper.sh --yolo <brief>
#
# The contract-compliant shape is prompt-passthrough-wrapper.sh.
# See swarm/docs/design/launch-command-contract.md.

agent="${AGENT_CLI:-agent-cli}"
flags=""
for arg in "$@"; do
  case "$arg" in
    # The dedicated branch that does pass the brief through.
    --dispatch) exec "$agent" "$@" ;;
    -*) flags="$flags $arg" ;;
  esac
done
# Deliberate word splitting: the flags were collected above as one string.
# shellcheck disable=SC2086
exec "$agent" $flags
