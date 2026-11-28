#!/bin/sh
# Fixture: the contract-compliant shape — one path, the brief travels in the
# agent's own argv, and `exec` replaces the wrapper so the process the agent
# reports is the agent's.
#
#   AGENT_CLI=<stub> sh prompt-passthrough-wrapper.sh --yolo <brief>
#
# See swarm/docs/design/launch-command-contract.md.

exec "${AGENT_CLI:-agent-cli}" "$@"
