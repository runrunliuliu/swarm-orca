"""Remote Board: the center-side Board service for multi-host Peer Swarm (issue #665 / C1).

Independent of `peer_swarm/`'s local `board-inspect` path: this package is the HTTP service
(design `docs/design/peer-long-horizon/multi-host-scaling.md` §3.1) plus its persistence,
snapshot compiler and token store. It speaks only the §4.2 logical vocabulary — `trialId`,
`nodeId`, `slotId`, `generation`, `branch`, `headSha` — never executor-private fields.
"""
