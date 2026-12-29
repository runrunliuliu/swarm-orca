#!/usr/bin/env python3
"""Global Control Plane entry point (issue #666 / C3, multi-host-scaling §2/§5.2).

Two subcommands, mirroring `remote_board_server.py`:

* `serve` — run the HTTP control plane over a SQLite file (the D-level store);
* `mint-token` — provision one short-lived Bearer token into a `0600` file. The
  raw secret is written exactly once and never logged; only its sha256 reaches
  the store.

The wire stays §4.2-clean: logical ids only, no host paths, no Orca handles.
"""

import argparse
import json
import os
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from peer_swarm.control_plane import (DEFAULT_TOKEN_TTL_SECONDS,  # noqa: E402
                                      ControlPlaneService,
                                      ControlPlaneStore, make_server)


def _write_token_file(path, raw):
    try:
        fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        print(json.dumps({"ok": False, "error": "peer_cp_token_file_exists",
                          "details": {"out": str(path)}}))
        return False
    except OSError as error:
        print(json.dumps({"ok": False, "error": "peer_cp_token_file_unwritable",
                          "details": {"reason": str(error)[:200]}}))
        return False
    try:
        view = memoryview((raw + "\n").encode("utf-8"))
        while view:
            view = view[os.write(fd, view):]
        os.fsync(fd)
    finally:
        os.close(fd)
    return True


def _serve(args):
    store = ControlPlaneStore.open_sqlite(args.db)
    service = ControlPlaneService(store, archive_dir=args.archive_dir,
                                  default_lease_timeout_ms=args.lease_timeout_ms,
                                  default_heartbeat_interval_ms=args.heartbeat_interval_ms)
    server = make_server(service, host=args.bind, port=args.port)
    host, port = server.server_address[:2]
    print(json.dumps({"ok": True, "listening": "%s:%d" % (host, port),
                      "db": str(args.db), "archiveDir": str(args.archive_dir)}))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        store.close()
    return 0


def _mint_token(args):
    store = ControlPlaneStore.open_sqlite(args.db)
    try:
        raw = store.mint_token(trial_id=args.trial, node_id=args.node,
                               scopes=args.scopes.split(","),
                               ttl_seconds=args.ttl_seconds, now=time.time())
    except ValueError as error:
        print(json.dumps({"ok": False, "error": "peer_cp_token_invalid",
                          "details": {"reason": str(error)[:200]}}))
        return 1
    finally:
        store.close()
    if not _write_token_file(args.out, raw):
        return 1
    print(json.dumps({"ok": True, "trialId": args.trial, "nodeId": args.node,
                      "out": str(args.out), "scopes": args.scopes,
                      "ttlSeconds": args.ttl_seconds}))
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    serve = sub.add_parser("serve", help="run the Global Control Plane HTTP service")
    serve.add_argument("--db", default="control-plane.sqlite3")
    serve.add_argument("--archive-dir", required=True,
                       help="root under which node archive artifacts are stored")
    serve.add_argument("--bind", default="127.0.0.1")
    serve.add_argument("--port", type=int, default=8090)
    serve.add_argument("--lease-timeout-ms", type=int, default=90_000)
    serve.add_argument("--heartbeat-interval-ms", type=int, default=20_000)

    mint = sub.add_parser("mint-token",
                          help="provision a short-lived Bearer token into a 0600 file")
    mint.add_argument("--db", default="control-plane.sqlite3")
    mint.add_argument("--trial", default="*",
                      help="trial id the token is bound to ('*' for operator/service)")
    mint.add_argument("--node", default="*",
                      help="node id the token is bound to ('*' for operator/service)")
    mint.add_argument("--scopes", default="node",
                      help="comma-separated subset of node,operator,service")
    mint.add_argument("--ttl-seconds", type=int, default=DEFAULT_TOKEN_TTL_SECONDS)
    mint.add_argument("--out", required=True)

    args = parser.parse_args(argv)
    if args.command == "serve":
        return _serve(args)
    return _mint_token(args)


if __name__ == "__main__":
    sys.exit(main())
