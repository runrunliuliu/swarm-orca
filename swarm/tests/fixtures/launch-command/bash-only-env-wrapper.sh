#!/bin/sh
# Fixture: a launch command that is a wrapper sourcing a bash-only environment
# script, then execs the agent. Run it with `sh` (dash) or under a zsh login
# shell to reproduce the two symptoms issue #88 saw *before* the TUI:
#
#   shopt: not found
#   Bad substitution
#
# The wrapper keeps going and the agent still starts; that is the point. The
# noise is a shell-compatibility defect of the wrapper, not proof that the
# launch command did not run, and it says nothing about the brief.
#
#   AGENT_CLI=<stub> sh bash-only-env-wrapper.sh --yolo <brief>
#
# Why the subshell: an expansion error inside a sourced file exits the shell
# it is sourced into, so a wrapper that means to tolerate a broken environment
# has to isolate it — exactly what the incident's wrapper did not do
# consistently. See swarm/docs/design/launch-command-contract.md.

( . "$(dirname "$0")/bash-only-env.sh" ) || true
exec "${AGENT_CLI:-agent-cli}" "$@"
