"""Peer Swarm: the generic evaluator protocol (D5 / issue #140) and the Python Runner (D4 / #139).

The package deliberately keeps the Runner core benchmark-agnostic: edit surfaces, harness
commands and scoring formulae live in `peer_swarm/adapters/`. The trusted service in
`peer_swarm/evaluator.py` stores candidate bytes before queueing, evaluates the stored copy in a
separate process, and never imports submitted code.

Public boundary: nothing here reads host paths, credentials or calibration data. Deployment
values (baseline directories, harness argv, archive roots) are inputs supplied at runtime by the
private execution plan; `swarm/docs/peer-swarm/evaluator.md` documents the contract.
"""

PROTOCOL_VERSION = 1
