# Fixture: a bash-only environment script, of the kind a launch wrapper sources.
#
# Both constructs are bash syntax. Sourced from /bin/sh (dash) or zsh they fail
# before the agent's TUI starts, which is the noise issue #88 reported as
# "looks like the launch failed": `shopt: not found` and `Bad substitution`.
#
# This file is not a launcher. The minimal reproduction is
# `swarm/tests/fixtures/launch-command/bash-only-env-wrapper.sh`, documented in
# swarm/docs/design/launch-command-contract.md.

shopt -s nullglob

AGENT_ENV_NAME=ORCA_FIXTURE_FLAG
printf 'bash-only-env: %s\n' "${!AGENT_ENV_NAME}"
