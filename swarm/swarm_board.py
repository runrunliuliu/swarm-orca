#!/usr/bin/env python3
"""`swarm-board` — the Worker-facing thin Board command for `remote_http` plans.

Exposed to Workers as `swarm-board` (multi-host-scaling §3.1.1/§4.2): deployments put
this file on PATH under that name (e.g. `ln -s swarm_board.py swarm-board` or a
packaged script alias); the module itself is `peer_swarm.board_remote.cli_main`.
It speaks only the public Remote Board HTTP contract — `post|list|read|search|
healthz` — and never exposes control-plane paths, database credentials or `orcad`
concepts. Configuration is `--endpoint/--token-file/--trial` or the `SWARM_BOARD_*`
environment names; there are no defaults that could silently point at the wrong
service.
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from peer_swarm.board_remote import cli_main  # noqa: E402

if __name__ == "__main__":
    sys.exit(cli_main())
